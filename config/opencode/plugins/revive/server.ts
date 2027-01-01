import type { OpenCodeEvent, SessionExecutionFailed } from "@opencode/client/promise";
import { Plugin } from "@opencode/plugin";
import { Effect, Fiber, Schema } from "effect";
import { onRecovery, ready as usable, refreshLimited } from "../anthropic/credentials.ts";
import { survey } from "../anthropic/pool.ts";
import { located } from "../mail/store.ts";
import { api as openai } from "../openai/rpc.ts";
import { Failure, free, inspect, started } from "./guard.ts";
import { ended, type Root, tell, waiting } from "./jobs.ts";

const types = ["session.execution.failed", "credential.switched", "session.step.ended"] as const;
type Event = Extract<OpenCodeEvent, { type: (typeof types)[number] }> | { type: "claude.recovered"; created: number };
const key = "incidents";
const lifetime = 24 * 60 * 60 * 1000;
const text = (provider: string) =>
  [
    `${provider} access returned after an authentication failure. Inspect the actual session, pending work and any effects first.`,
    "Continue only unfinished work that is still approved. Yield to newer instructions and stop if the state is unclear.",
    "Do not repeat prompts, tools or effects, grant approvals, or automatically restart children. This notice authorizes nothing.",
  ].join(" ");

const Incident = Schema.Struct({ ...Failure.fields, model: Schema.String, claimed: Schema.Boolean, hints: Schema.Int });
type Incident = typeof Incident.Type;
const Ledger = Schema.Struct({
  switched: Schema.Int,
  hint: Schema.Int,
  claudeHint: Schema.optional(Schema.Int),
  incidents: Schema.Array(Incident),
});
type Ledger = typeof Ledger.Type;
type Listener = { ctx: Plugin.Context; signal: AbortSignal; ready?: boolean };
type Target = { listener: Listener; entry: Incident; modelID: string };
type Fail = (stage: string) => void;
type Owner = {
  listeners: Set<Listener>;
  waiting: Set<() => void>;
  queue: Promise<void>;
  ledger?: Ledger;
  switched: number;
  searched?: boolean;
  /** Roots with a job notice to hear about whose folder isn't ready. They can move or get another notice, so look them up again. */
  jobs?: Set<string>;
};

const shared = Symbol.for("opencode.revive");
const host = globalThis as typeof globalThis & { [shared]?: Map<string, Owner> };
const owners = (host[shared] ??= new Map());

function authentication({ type, status, message }: SessionExecutionFailed["data"]["error"]) {
  if (type === "provider.rate-limit") return status === 429 && message === refreshLimited;
  if (status !== undefined && status !== 401) return false;
  if (type !== "provider.auth" && type !== "provider.unknown" && type !== "provider.invalid-request") return false;
  if (
    /^(?:(?:token_expired|expired_token|invalid_token|authentication_error|invalid_request_error): )?Your authentication token has expired\. Please try refreshing it\.$/u.test(
      message,
    )
  )
    return true;
  if (message === "This ChatGPT connection is no longer valid. Reconnect to ChatGPT.") return true;
  if (type !== "provider.auth" || /quota|usage limit|rate limit|refusal|forbidden/iu.test(message)) return false;
  return (
    status === 401 ||
    message === "This ChatGPT sign-in has expired or was revoked. Connect again." ||
    message === "Request failed: 401" ||
    /^(?:your )?(?:access |authentication )?token (?:has |is )?expired\b/iu.test(message)
  );
}

function recent(at: number) {
  const age = Date.now() - at;
  return age >= 0 && age < lifetime;
}

type Run = { owner: Owner; file: string; source: Listener; fail: Fail };

const home = ({ ctx: { location } }: Listener, row: { directory: string; workspace: string | null }) =>
  location.directory === row.directory && (location.workspaceID ?? null) === row.workspace;

async function check({ owner, file, source }: Run, entry: Incident): Promise<Target | undefined> {
  const row = inspect(file, entry);
  if (!row || row.model !== entry.model) return;
  const local = () => [...owner.listeners].findLast((listener) => home(listener, row));
  if (!local()) {
    // Listing forms loads the target location so we can check its permissions.
    await source.ctx.session.form.list({ sessionID: entry.sessionID });
    if (!local() && !source.signal.aborted)
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          owner.waiting.delete(ready);
          source.signal.removeEventListener("abort", done);
          resolve();
        };
        const ready = () => {
          if (local()) done();
        };
        const timer = setTimeout(done, 5_000);
        owner.waiting.add(ready);
        source.signal.addEventListener("abort", done, { once: true });
      });
  }
  const listener = local();
  if (!listener) throw new Error("Location unavailable");
  if (await free(listener.ctx, file, entry.sessionID)) return { listener, entry, modelID: row.modelID };
}

async function probe({ listener: { ctx, signal }, entry, modelID }: Target) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const result = await ctx.rpc(openai).probe({ sessionID: entry.sessionID, modelID }, { signal: timeout });
  return !timeout.aborted && /^ok[.!]?$/iu.test(result.trim());
}

async function verify(run: Run, group: Target[], switched: number, login: boolean) {
  const attempt = async () => {
    const target = group.find(({ listener }) => !listener.signal.aborted);
    if (!target || switched !== run.owner.switched) return false;
    if (await probe(target).catch(() => false)) return true;
    run.fail("access probe");
    return false;
  };
  if (await attempt()) return true;
  if (!login || switched !== run.owner.switched || !group.some(({ listener }) => !listener.signal.aborted))
    return false;
  await Bun.sleep(1_000);
  return attempt();
}

type Claim = (entry: Incident, claimed: boolean) => Promise<void>;

const claude = (entry: Incident) => JSON.parse(entry.model).providerID !== "openai";

async function dispatch(run: Run, { listener, entry, modelID }: Target, switched: number, claim: Claim) {
  const local = claude(entry);
  const current = () => !listener.signal.aborted && (local || run.owner.switched === switched) && recent(entry.at);
  if (!current()) return;
  await claim(entry, true);
  try {
    if (!current()) return claim(entry, false);
    const available = await free(listener.ctx, run.file, entry.sessionID);
    const accounts = local && available ? await survey(modelID) : undefined;
    if (!current()) return claim(entry, false);
    if (!available) return;
    if (inspect(run.file, entry)?.model !== entry.model) return;
    if (accounts && !accounts.some(({ id, capped, inactive }) => !inactive && !capped.length && usable(id)))
      return claim(entry, false);
  } catch {
    run.fail("final inspection");
    await claim(entry, false);
    return;
  }
  const provider = local ? "Claude" : "OpenAI";
  await listener.ctx.session
    .synthetic({
      sessionID: entry.sessionID,
      id: `msg_revive_${entry.idle}`,
      text: text(provider),
      description: `${provider} access returned`,
      metadata: { source: "revive", failure: entry.idle },
      delivery: "queue",
    })
    .catch(() => run.fail("synthetic delivery"));
}

async function record(run: Run, event: SessionExecutionFailed, incidents: readonly Incident[]) {
  const { sessionID } = event.data;
  if (incidents.some((entry) => entry.sessionID === sessionID && entry.seq >= event.durable.seq)) return;
  const failure = { sessionID, idle: event.id.replace(/^evt_/u, "msg_"), at: event.created, seq: event.durable.seq };
  const row = inspect(run.file, failure, event.data.error);
  if (!row) return;
  const available = await free(run.source.ctx, run.file, sessionID).catch(() => run.fail("initial inspection"));
  if (available === false) return;
  const entry = { ...failure, model: row.model, claimed: false, hints: 0 };
  return [...incidents.filter((item) => item.sessionID !== sessionID), entry].slice(-128);
}

function candidates(
  file: string,
  { switched, hint, claudeHint = 0, incidents }: Ledger,
  event: Exclude<Event, SessionExecutionFailed>,
) {
  if (event.type !== "session.step.ended")
    return incidents.filter(
      (entry) => !entry.claimed && entry.at < event.created && claude(entry) === (event.type === "claude.recovered"),
    );
  const pending = incidents.filter((entry) => {
    if (entry.claimed || entry.sessionID === event.data.sessionID || entry.hints >= 3) return false;
    const last = claude(entry) ? claudeHint : hint;
    return !last || event.created >= last + 10 * 60_000;
  });
  if (!pending.length) return [];
  const step = started(file, event);
  if (!step) return [];
  const local = step.providerID !== "openai";
  if (!local && step.started <= switched) return [];
  return pending.filter((entry) => claude(entry) === local && entry.at < step.started);
}

async function inspectTargets(run: Run, pending: Incident[]) {
  const held = new Set<Incident>();
  const checked = await Promise.all(
    pending.map(async (entry) => {
      try {
        const target = await check(run, entry);
        if (!target) held.add(entry);
        return target;
      } catch {
        run.fail("target inspection");
      }
    }),
  );
  return { held, targets: checked.filter((target) => target !== undefined) };
}

async function handle(run: Run, event: Event) {
  const {
    owner,
    source: { ctx },
    file,
  } = run;
  if (!owner.ledger) {
    const stored = await ctx.storage.get(key);
    owner.ledger =
      stored === undefined ? { switched: 0, hint: 0, incidents: [] } : Schema.decodeUnknownSync(Ledger)(stored);
    owner.switched = Math.max(owner.switched, owner.ledger.switched);
  }
  let ledger = owner.ledger;
  const save = async (changes: Partial<Ledger>) => {
    ledger = { ...ledger, ...changes };
    owner.ledger = undefined;
    await ctx.storage.set(key, ledger);
    owner.ledger = ledger;
  };
  const live = ledger.incidents.filter((entry) => recent(entry.at));
  if (live.length !== ledger.incidents.length) await save({ incidents: live });
  if (event.type === "session.execution.failed") {
    const incidents = await record(run, event, live);
    if (incidents) await save({ incidents });
    return;
  }
  const login = event.type === "credential.switched";
  if (login) {
    if (event.created <= ledger.switched) return;
    await save({ switched: event.created });
    if (!event.data.credentialID) return;
  }
  const { switched } = ledger;
  const pending = candidates(file, ledger, event);
  if (!pending.length) return;
  const local = claude(pending[0]);
  if (!local && switched !== owner.switched) return;
  const { held, targets } = await inspectTargets(run, pending);
  if (!local && switched !== owner.switched) return;
  const used = new Set(event.type === "session.step.ended" ? targets.map(({ entry }) => entry) : []);
  const incidents = live.map((entry) => {
    if (held.has(entry)) return Object.assign({}, entry, { claimed: true });
    if (used.has(entry)) return Object.assign({}, entry, { hints: entry.hints + 1 });
    return entry;
  });
  if (used.size) await save({ [local ? "claudeHint" : "hint"]: event.created, incidents });
  else if (held.size) await save({ incidents });
  const claim: Claim = (entry, claimed) =>
    save({
      incidents: ledger.incidents.map((item) =>
        item.idle === entry.idle ? Object.assign({}, item, { claimed }) : item,
      ),
    });
  const access = new Map<string, boolean>();
  const groups = Map.groupBy(targets, (target) => target.modelID);
  await targets.reduce(async (previous, target) => {
    await previous;
    if (local) return dispatch(run, target, switched, claim);
    const { modelID } = target;
    if (!access.has(modelID)) access.set(modelID, await verify(run, groups.get(modelID)!, switched, login));
    if (access.get(modelID)) await dispatch(run, target, switched, claim);
  }, Promise.resolve());
}

export function attach(ctx: Plugin.Context, file: string, fail: Fail) {
  const owner: Owner = owners.get(file) ?? {
    listeners: new Set(),
    waiting: new Set(),
    queue: Promise.resolve(),
    switched: 0,
  };
  owners.set(file, owner);
  const controller = new AbortController();
  const listener: Listener = { ctx, signal: controller.signal };
  owner.listeners.add(listener);
  for (const ready of owner.waiting) ready();
  const run = { owner, file, source: listener, fail };
  const since = Date.now();
  const receive = (event: Event) => {
    if (controller.signal.aborted || event.created < since || !recent(event.created)) return;
    if (event.type === "session.execution.failed" && !authentication(event.data.error)) return;
    if (event.type === "credential.switched") {
      if (event.data.integrationID !== "openai") return;
      owner.switched = Math.max(owner.switched, event.created);
    }
    owner.queue = owner.queue.then(() => handle(run, event)).catch(() => fail(event.type));
    return owner.queue;
  };
  const unsubscribe = onRecovery(({ at }) => {
    if (owner.listeners.values().next().value === listener) void receive({ type: "claude.recovered", created: at });
  });
  const close = async () => {
    unsubscribe();
    controller.abort();
    owner.listeners.delete(listener);
    await owner.queue;
    if (!owner.listeners.size) owners.delete(file);
  };
  const jobs = (owner.jobs ??= new Set<string>());
  const deliver = async (item: Root) => {
    const target = [...owner.listeners].findLast((other) => home(other, item));
    if (target?.ready) return tell(target.ctx, file, item.sessionID);
    jobs.add(item.sessionID);
    // Listing forms loads the folder, which then takes its own sessions.
    if (!target) await ctx.session.form.list({ sessionID: item.sessionID });
  };
  const report = async (find: () => Root[]) => {
    const failed = () => {
      if (!controller.signal.aborted) fail("job report");
    };
    try {
      await Promise.all(find().map((item) => deliver(item).catch(failed)));
    } catch {
      failed();
    }
  };
  const start = () =>
    report(() => {
      listener.ready = true;
      if (!owner.searched) {
        const found = waiting(file);
        owner.searched = true;
        return found;
      }
      return [...jobs].flatMap((sessionID) => {
        const found = waiting(file, sessionID);
        if (found.some((item) => !home(listener, item))) return [];
        jobs.delete(sessionID);
        return found;
      });
    });
  // Every folder hears every event, so only the first one looks.
  const look = async (sessionID: string, find: (file: string, sessionID: string) => Root[] = waiting) => {
    if (owner.listeners.values().next().value === listener) await report(() => find(file, sessionID));
  };
  return { receive, start, look, close, signal: controller.signal };
}

export default Plugin.define({
  id: "revive",
  setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("revive: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const fail: Fail = (stage) => {
      log(Effect.logWarning(`revive: ${stage} failed`));
    };
    const file = located(ctx.app.channel);
    const { signal, receive, start, look, close } = attach(ctx, file, fail);
    const { directory, workspaceID } = ctx.location;
    const watch = async () => {
      const watched = [
        ...types,
        "plugin.updated",
        "session.inbox.enqueued",
        "session.moved",
        "session.execution.succeeded",
      ] as const;
      for await (const event of ctx.event.subscribe({ types: [...watched], signal })) {
        if (event.type === "plugin.updated") {
          // The checks call other plugins, so a folder reports nothing until it has loaded them all.
          const { location } = event;
          if (!location || (location.directory === directory && location.workspaceID === workspaceID)) void start();
        } else if (event.type === "session.inbox.enqueued") {
          const { item, sessionID } = event.data;
          if (item.type === "synthetic" && item.payload.metadata?.jobID) void look(sessionID, ended);
        } else if (event.type === "session.moved") {
          // Its old folder may never have loaded, so its new one takes over.
          void look(event.data.sessionID);
        } else if (event.type === "session.execution.succeeded") void look(event.data.sessionID);
        else void receive(event);
      }
    };
    watch().catch(() => {
      if (!signal.aborted) fail("event stream");
    });
    return close;
  },
});
