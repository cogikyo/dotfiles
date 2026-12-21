import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { Rpc } from "@opencode/plugin/rpc";
import { Model } from "@opencode/schema/model";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { TokenUsage } from "@opencode/schema/token-usage";
import { Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { all, mains, pick } from "../anthropic/pool.ts";
import {
  candidate,
  candidates,
  current,
  hiddenRoot,
  managed,
  ready,
  remember,
  replace,
  resolved,
  revision,
  supported,
} from "./choices.ts";
import { picks, pool } from "./picks.ts";
import type { api, Apply, Choice } from "./rpc.ts";
import { tag } from "./tags.ts";
import { serial } from "./writes.ts";

type Listed = {
  readonly providerID: string;
  readonly id: string;
  readonly variants: readonly { readonly id: string }[];
};

type Named = Listed & { readonly name: string };

type Ref = { providerID: string; id: string; variant?: string };

type Target = { ref: Ref; intent?: Ref } | NonNullable<ReturnType<typeof lacks>>;

const refuse = <T extends string>(reason: T, text: string) => ({ reason, text });

const most = 8;

const accounts = new Set<string>(mains.map((account) => account.id));

const pooled = (list: readonly Named[]) =>
  list
    .filter((info) => accounts.has(info.providerID))
    .map(({ id, name, variants }) => ({ providerID: pool, id, name, variants }));

const aliased = (list: readonly Named[]) => [...list.filter((info) => info.providerID !== pool), ...pooled(list)];

const offered = (found: readonly Listed[]) => [
  ...new Set(found.flatMap((info) => info.variants.map((option) => option.id))),
];

function lacks(list: readonly Listed[], ref: Ref) {
  const found = list.filter((info) => info.providerID === ref.providerID && info.id === ref.id);
  if (!found.length) return refuse("model_unavailable", `${ref.providerID}/${ref.id} is not an available model`);
  const variants = offered(found);
  if (ref.variant && !variants.includes(ref.variant))
    return refuse(
      "variant_unavailable",
      `${ref.providerID}/${ref.id} has no ${ref.variant} variant; it has ${variants.join(", ") || "none"}`,
    );
  return undefined;
}

export const missing = (list: readonly Listed[], ref: Ref) => lacks(list, ref)?.text;

export async function available(ctx: Plugin.Context, tool: string, text: string) {
  const ref = Model.Ref.parse(text);
  const why = missing((await ctx.model.list()).data, ref);
  if (why) throw new Error(`${tool}: ${why}`);
  return ref;
}

const unavailable = (list: readonly Named[], ref: Ref) => lacks(ref.providerID === pool ? pooled(list) : list, ref);

async function checkDefault(ctx: Plugin.Context, ref: Ref) {
  if (!supported(ctx.app)) return refuse("unsupported", "this host cannot select a model before each reply");
  if (ref.providerID === claudeAccounts.trend.id) return refuse("provider_refused", "Trend cannot be a root default");
  const { data } = await ctx.model.list({ types: ["chat"] });
  return unavailable(
    data.filter((info) => info.status !== "deprecated"),
    ref,
  );
}

export async function apply(ctx: Plugin.Context, ref: Ref) {
  const why = await checkDefault(ctx, ref);
  if (why) throw new Error(`sessions: ${why.text}`);
  return replace(ctx.app, ref);
}

function next({ model, revision: token }: { model: Ref; revision: string }) {
  return {
    providerID: model.providerID,
    modelID: model.id,
    ...(model.variant ? { variant: model.variant } : {}),
    revision: token,
  };
}

export async function orchestratorDefault(ctx: Plugin.Context, store: string, roots: readonly string[]) {
  if (!supported(ctx.app)) return null;
  let choice = current(ctx.app);
  let ids: string[] = [];
  if (choice && roots.length) {
    ids = await candidates(ctx, store, roots);
    choice = current(ctx.app);
  }
  if (!choice) return { active: false } as const;
  return {
    active: true as const,
    ...next(choice),
    next: Object.fromEntries(ids.map((id) => [id, next(resolved(choice, id))])),
  };
}

export async function setOrchestratorDefault(
  ctx: Plugin.Context,
  { providerID, modelID, variant, expectedRevision, revision: generation }: typeof Apply.Type,
  context: RpcCallContext<(typeof api)["methods"]["setOrchestratorDefault"]>,
) {
  const ref = { providerID, id: modelID, ...(variant ? { variant } : {}) };
  const why = await checkDefault(ctx, ref);
  if (why) return context.error(why.reason, `sessions: ${why.text}`, {});
  if (expectedRevision !== (current(ctx.app)?.revision ?? "") || generation === expectedRevision)
    return context.error("stale", "sessions: the root default changed", {});
  return { active: true as const, ...next(replace(ctx.app, ref, generation)), next: {} };
}

const runSelection = Rpc.define({
  id: "experimental.run-selection",
  methods: {
    capture: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ sessionID: Schema.optional(Session.ID), launched: Schema.optional(Schema.Finite) }),
      ),
      output: Schema.toStandardSchemaV1(Schema.NullOr(Schema.String)),
    },
    stage: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          sessionID: Session.ID,
          messageID: SessionMessage.ID,
          revision: Schema.NullOr(Schema.String),
          model: Model.Ref,
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Boolean),
    },
  },
  events: {},
});

type Selection =
  | {
      source: "command" | "agent";
      sessionID: string;
      agent?: string;
      model: Ref;
      defer?: () => SessionMessage.ID | undefined;
    }
  | { source: "prompt"; sessionID: string; messageID: string; commit?: () => void };

type TurnHost = Plugin.Context & {
  session: {
    hook(name: "experimental.turn", run: (event: { sessionID: string }) => Promise<void>): Promise<unknown>;
    hook(name: "experimental.selection", run: (event: Selection) => Promise<void>): Promise<unknown>;
  };
};

const turnHost = (ctx: Plugin.Context): ctx is TurnHost => supported(ctx.app);

const key = Symbol.for("opencode.sessions.run-selection");
type Pending = Map<string, { sessionID: string; commit: () => void; timer: ReturnType<typeof setTimeout> }>;
const host = globalThis as typeof globalThis & { [key]?: Pending };

export async function replies(ctx: Plugin.Context) {
  if (!turnHost(ctx)) return;
  const pending: Pending = (host[key] ??= new Map());
  const stage = (sessionID: string, messageID: string, ref: Ref, captured: string | null) => {
    if (pending.has(messageID)) throw new Error("Duplicate pending run selection");
    const timer = setTimeout(() => pending.delete(messageID), 300_000);
    timer.unref();
    pending.set(messageID, {
      sessionID,
      timer,
      commit() {
        const choice = current(ctx.app);
        if (!choice || captured !== revision(choice, sessionID)) return;
        remember(choice, sessionID, ref.variant === "default" ? { providerID: ref.providerID, id: ref.id } : ref);
      },
    });
  };
  await ctx.rpc.register(runSelection, {
    async capture({ sessionID, launched }) {
      const choice = current(ctx.app);
      return choice ? revision(choice, sessionID, launched) : null;
    },
    async stage(input) {
      const choice = current(ctx.app);
      if (!choice) return false;
      const root = await ctx.session.get({ sessionID: input.sessionID });
      if (!(await managed(ctx, root, choice))) return false;
      stage(input.sessionID, input.messageID, input.model, input.revision);
      return true;
    },
  });
  await ctx.session.hook("experimental.selection", async (event) => {
    if (event.source === "prompt") {
      const entry = pending.get(event.messageID);
      if (entry?.sessionID !== event.sessionID) return;
      pending.delete(event.messageID);
      clearTimeout(entry.timer);
      event.commit = entry.commit;
      return;
    }
    const choice = current(ctx.app);
    const captured = choice && revision(choice, event.sessionID);
    const root = await ctx.session.get({ sessionID: event.sessionID });
    const target = event.agent ? { ...root, agent: event.agent } : root;
    if (!(await candidate(ctx, target))) return;
    event.defer = () => {
      if (!current(ctx.app)) return;
      const id = SessionMessage.ID.create();
      if (event.source === "command" && captured) stage(event.sessionID, id, event.model, captured);
      return id;
    };
  });
  await ctx.session.hook("experimental.turn", async ({ sessionID }) => {
    const choice = current(ctx.app);
    if (!choice) return;
    await serial(sessionID, async () => {
      const root = await ctx.session.get({ sessionID });
      if (!(await managed(ctx, root, choice))) return;
      const { model: ref, pinned } = resolved(choice, sessionID);
      if (!pinned && !ready(ctx.app, root)) return;
      const { data: list } = await ctx.model.list({ types: ["chat"] });
      const why = unavailable(list, ref);
      if (why) throw new Error(`sessions: ${why.text}`);
      if (ref.providerID !== pool) return ctx.session.switchModel({ sessionID, model: ref });
      const eligible = mains.filter((account) => !missing(list, { ...ref, providerID: account.id }));
      const fresh = root.time.idle === undefined && TokenUsage.total(root.tokens) === 0;
      const previous = (!fresh || pinned) && root.model?.id === ref.id ? root.model.providerID : undefined;
      const { account } = await pick(ref.id, eligible, pinned && !fresh ? "manual" : "launch", previous);
      await ctx.session.switchModel({ sessionID, model: { ...ref, providerID: account.id } });
    });
  });
}

type Source = { caller: string } | { store: string; expectedRevision: string };

function hidden(source: Source, session: { id: string; title?: string }) {
  return "caller" in source
    ? session.id !== source.caller && tag(session.title)?.flags.includes("refusals")
    : hiddenRoot(source.store, session.id);
}

export async function select(
  ctx: Plugin.Context,
  sessionID: string,
  target: (list: readonly Named[]) => Target | Promise<Target>,
  source: Source,
) {
  return serial(sessionID, async () => {
    const session = await ctx.session.get({ sessionID });
    if (session.parentID) return refuse("child_session", `${sessionID} is a child session; lanes route child models`);
    if (hidden(source, session)) return refuse("refusals", `${sessionID} is hidden from agents by the refusals flag`);
    const list = (await ctx.model.list()).data;
    const selected = await target(list);
    if ("reason" in selected) return selected;
    const { ref, intent = ref } = selected;
    const refusal = lacks(list, ref);
    if (refusal) return refusal;
    const choice = current(ctx.app) && (await candidate(ctx, session)) ? current(ctx.app) : undefined;
    if ("expectedRevision" in source && source.expectedRevision !== (choice ? revision(choice, sessionID) : ""))
      return refuse("stale", `${sessionID} has a different model choice now`);
    if (choice) {
      remember(choice, sessionID, intent);
      const { busy, idle } = session.time;
      if (busy !== undefined && busy > (idle ?? -1)) return { session, ref };
    }
    await ctx.session.switchModel({ sessionID: session.id, model: ref });
    return { session, ref };
  });
}

export async function models(ctx: Plugin.Context) {
  const list = (await ctx.model.list()).data;
  const view = aliased(list);
  return picks.flatMap((option) => {
    const found = view.filter((info) => info.providerID === option.providerID && info.id === option.modelID);
    const variants = offered(found);
    return variants.includes(option.variant) && variants.length <= most ? [{ ...option, variants }] : [];
  });
}

const entries = 200;

const slug = /^[a-z0-9._-]{1,64}$/;

const effort = /^[a-z0-9_-]{1,32}$/;

const fits = (name: string) =>
  name.isWellFormed() && !/^\p{White_Space}*$/u.test(name) && /^.{0,64}$/su.test(name) && !/\p{Cc}/u.test(name);

export async function catalog(ctx: Plugin.Context) {
  const list = (await ctx.model.list()).data;
  const view = aliased(list).filter((info) => !accounts.has(info.providerID));
  const found = Map.groupBy(view, (info) => `${info.providerID}/${info.id}`).values();
  return [...found]
    .flatMap((group) => {
      const [{ providerID, id: modelID, name }] = group;
      if (!slug.test(providerID) || !slug.test(modelID)) return [];
      const variants = offered(group);
      return [
        {
          providerID,
          modelID,
          name: fits(name) ? name : modelID,
          variants: variants.length > most ? [] : variants.filter((variant) => effort.test(variant)),
        },
      ];
    })
    .toSorted((left, right) => left.providerID.localeCompare(right.providerID) || left.name.localeCompare(right.name))
    .slice(0, entries);
}

export async function setModel(
  ctx: Plugin.Context,
  store: string,
  { sessionID, providerID, modelID, variant, expectedRevision = "" }: typeof Choice.Type,
  context: RpcCallContext<(typeof api)["methods"]["setModel"]>,
) {
  const ref = { providerID, id: modelID, ...(variant ? { variant } : {}) };
  const result = await select(
    ctx,
    sessionID,
    async (list) => {
      if (providerID !== pool) return { ref };
      const refusal = lacks(pooled(list), ref);
      if (refusal) return refusal;
      const eligible = all.filter((account) => !lacks(list, { ...ref, providerID: account.id }));
      const { account } = await pick(modelID, eligible);
      return { ref: { ...ref, providerID: account.id }, intent: account.main ? ref : undefined };
    },
    { store, expectedRevision },
  );
  if ("reason" in result) return context.error(result.reason, `sessions: ${result.text}`, { sessionID });
  return result.ref;
}
