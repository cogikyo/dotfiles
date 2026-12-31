import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { unavailable, type Ref } from "../lanes/pick.ts";
import { room, type Alignment } from "./align.ts";
import {
  contains,
  current,
  decodeModel,
  type Default,
  folder,
  globalWrite,
  type History,
  managed,
  observe,
  pickIDs,
  type Receipt,
  records,
  remember,
  roster,
  saveRecords,
  settled,
  type Skip,
  source,
  stored,
  type Switch,
  withdraw,
} from "./choices.ts";
import { load, loaded, place } from "./locations.ts";
import { models } from "./model.ts";
import { opus } from "./picks.ts";
import { missing } from "./request.ts";
import { roleOf } from "./roles.ts";
import type { api, Batch, Switches, Undo } from "./rpc.ts";
import { serial } from "./writes.ts";

const slots = 4;
const duration = { "1h": 3_600_000, "6h": 21_600_000, "1d": 86_400_000 };
const key = Symbol.for("opencode.sessions.switches");
type Worker = { run: () => Promise<void>; fail: (error: unknown) => void };
type State = { sites: Set<Worker>; timer?: ReturnType<typeof setTimeout>; running?: boolean; again?: boolean };
const host = globalThis as typeof globalThis & { [key]?: State };
const state: State = (host[key] ??= { sites: new Set() });
type Context = RpcCallContext<(typeof api)["methods"]["switchModels"]>;

function schedule(delay = 0) {
  clearTimeout(state.timer);
  if (!state.sites.size) return;
  if (state.running) {
    state.again = true;
    return;
  }
  state.timer = setTimeout(() => {
    const worker = state.sites.values().next().value;
    if (!worker) return;
    state.running = true;
    void worker
      .run()
      .catch(worker.fail)
      .finally(() => {
        state.running = false;
        const again = state.again;
        state.again = false;
        schedule(again ? 0 : 5_000);
      });
  }, delay);
}

function occupied(entry: Switch) {
  return (
    !entry.retired &&
    entry.phase !== "undone" &&
    (entry.phase !== "active" || !!entry.completed.length || !!entry.forNew.length)
  );
}

function retire(history: History) {
  const used = history.switches.filter(occupied);
  if (used.length <= slots || used.some((row) => row.phase !== "active")) return history;
  const oldest = used.at(-1)!;
  if (oldest.returnAt) throw new Error("sessions: cannot retire a return");
  const { id, model, at } = oldest;
  return {
    ...history,
    baseline: [...oldest.forNew.map((role) => ({ id, model, at, role })), ...history.baseline],
    switches: history.switches.map((row) => (row === oldest ? { ...row, retired: true as const } : row)),
  };
}

function update(history: History, entry: Switch, revision = history.revision) {
  const switches = history.switches.map((row) => (row.id === entry.id ? entry : row));
  return retire({ ...history, revision, switches });
}

function reverse(history: History, entry: Switch) {
  return update(history, { ...entry, phase: "undoing" }, crypto.randomUUID());
}

function result(context: Context, receipt: Receipt) {
  return receipt === "done" ? { done: true as const } : context.error(receipt, `sessions: ${receipt}`, {});
}

function change(input: Batch | Undo, context: Context, offered?: Awaited<ReturnType<typeof models>>) {
  return serial(globalWrite, async () => {
    const choice = current();
    if (!choice) return result(context, "default_changed");
    const history = records(choice);
    const { commandID } = input;
    if (Object.hasOwn(history.receipts, commandID)) return result(context, history.receipts[commandID]);
    const save = (receipt: Receipt, next = history) => {
      saveRecords(choice, { ...next, receipts: { ...history.receipts, [commandID]: receipt } });
      if (receipt === "done") schedule();
      return result(context, receipt);
    };
    if ("switchID" in input) {
      const entry = history.switches.find((row) => row.id === input.switchID);
      if (!entry || entry.retired) return save("not_undoable");
      if (entry.phase === "undoing" || entry.phase === "undone") return save("done");
      if (!occupied(entry)) return save("not_undoable");
      return save("done", reverse(history, entry));
    }
    if (choice.revision !== input.defaultRevision) return save("default_changed");
    if (history.revision !== input.switchRevision) return save("switches_changed");
    const { providerID, modelID, variant, scope, sessions, forNew = [], returnAfter } = input;
    if (!sessions.length && !forNew.length) return save("nothing_to_switch");
    if (!offered) return save("provider_refused");
    const target = offered.find((row) => row.providerID === providerID && row.modelID === modelID);
    if (!target) return save("model_unavailable");
    if (!target.variants.includes(variant)) return save("variant_unavailable");
    const prior = history.switches.filter(occupied);
    const oldest = prior.at(-1);
    if (
      prior.length >= slots &&
      (prior.length > slots ||
        oldest?.phase !== "active" ||
        oldest.returnAt ||
        prior.some((row) => row.phase !== "active"))
    )
      return save("history_full");
    const at = Math.max(Date.now(), history.switches[0]?.at ?? 0);
    const entry: Switch = {
      id: commandID,
      at,
      scope,
      sessions,
      forNew,
      model: { providerID, id: modelID, variant },
      returnAt: returnAfter && at + duration[returnAfter],
      phase: "applying",
      skipped: {},
      completed: [],
    };
    return save("done", { ...history, revision: crypto.randomUUID(), switches: [entry, ...history.switches] });
  });
}

function pending(choice: Default, entry: Switch) {
  const now = current();
  if (!now || folder(now) !== folder(choice)) return;
  const history = records(now);
  const row = history.switches.find((item) => item.id === entry.id);
  if (row?.phase === entry.phase) return { now, history, row };
}

async function waiting(ctx: Plugin.Context) {
  const [offered, { data }] = await Promise.all([models(ctx), ctx.model.list({ types: ["chat"] })]);
  const check = room(data);
  const pairs = offered.flatMap(({ providerID, modelID, variants }) =>
    variants.map((variant) => ({ providerID, modelID, variant })),
  );
  const blocked = await Promise.all(
    pairs.map(
      async ({ providerID, modelID: id, variant }) =>
        !(await check({ model: { providerID, id, variant }, selectedAt: 0 })),
    ),
  );
  return pairs.filter((_, i) => blocked[i]);
}

function count(entry: Switch, roots: ReadonlyMap<string, { owner?: string; model?: Ref }>) {
  const { id, at, scope, forNew, phase, returnAt, model } = entry;
  const skipped = { changed: 0, gone: 0, pm: 0, unavailable: 0 };
  const totals = { pending: 0, moved: 0, waiting: 0, superseded: 0, skipped };
  const done = new Set(entry.completed);
  for (const { sessionID } of entry.sessions) {
    const skip = entry.skipped[sessionID];
    if (skip) {
      skipped[skip]++;
      continue;
    }
    const actual = roots.get(sessionID);
    if (actual?.owner === id) {
      if (actual.model && settled(actual.model, model)) totals.moved++;
      else totals.waiting++;
    } else if (!done.has(sessionID) && phase === "applying") totals.pending++;
    else totals.superseded++;
  }
  return {
    id,
    at,
    scope,
    forNew,
    phase,
    ...(returnAt && { returnAt }),
    providerID: model.providerID,
    modelID: model.id,
    variant: model.variant,
    ...totals,
  };
}

export function switching(ctx: Plugin.Context, store: string, aligned: Alignment, fail: Worker["fail"]) {
  const apply = async (choice: Default, entry: Switch) => {
    const remaining = entry.sessions.filter(
      ({ sessionID }) => !entry.skipped[sessionID] && !entry.completed.includes(sessionID),
    );
    const rows = await roster(
      store,
      remaining.map(({ sessionID }) => sessionID),
    );
    const locations = new Map(rows.map((root) => [place(root), root]));
    const supported = new Map<string, boolean>();
    await Promise.all(
      [...locations].map(async ([where, root]) => {
        await load(ctx, root).catch(fail);
        const here = loaded(root);
        if (!here) return;
        const data: Parameters<typeof room>[0] = (await here.model.list({ types: ["chat"] })).data;
        supported.set(
          where,
          !unavailable(
            data.filter((item) => item.status !== "deprecated"),
            entry.model,
          ),
        );
      }),
    );
    const roots = new Map(rows.map((root) => [root.id, root]));
    for (const member of remaining) {
      if (!pending(choice, entry)) return;
      const { sessionID, role, expectedRevision, allowPM } = member;
      await serial(sessionID, async () => {
        const root = roots.get(sessionID);
        const here = root && loaded(root);
        const moved = await serial(globalWrite, async () => {
          const fresh = pending(choice, entry);
          if (!fresh) return;
          const { now, history, row } = fresh;
          const skip = (reason: Skip) => {
            saveRecords(now, update(history, { ...row, skipped: { ...row.skipped, [sessionID]: reason } }));
            return false;
          };
          if (!contains(stored(now, sessionID), row.id)) {
            if (!here) return skip(root ? "unavailable" : "gone");
            const session = await here.session.get({ sessionID }).catch((error: unknown) => {
              if (!missing(error)) throw error;
            });
            if (!session || !managed(here, session) || !(await roster(store, [sessionID])).length) return skip("gone");
            const target = await observe(here, now, session);
            if (
              (roleOf(session) ?? "unassigned") !== role ||
              target.revision !== expectedRevision ||
              (target.model.providerID === row.model.providerID && settled(target.model, row.model))
            )
              return skip("changed");
            if (
              role === "coordinator" &&
              !allowPM &&
              (row.model.providerID !== opus.providerID ||
                row.model.id !== opus.modelID ||
                row.model.variant !== opus.variant)
            )
              return skip("pm");
            if (loaded(session.location) !== here || !supported.get(place(session.location)))
              return skip("unavailable");
            remember(now, sessionID, row.model, row);
          }
          saveRecords(now, update(history, { ...row, completed: [...row.completed, sessionID] }));
          return true;
        });
        if (moved) void aligned.queue(sessionID);
      });
    }
  };

  const undo = async (choice: Default, entry: Switch) => {
    for (const sessionID of pickIDs(choice)) {
      if (!pending(choice, entry)) return;
      if (!contains(stored(choice, sessionID), entry.id)) continue;
      await serial(sessionID, () =>
        serial(globalWrite, async () => {
          const fresh = pending(choice, entry);
          if (fresh) withdraw(ctx, fresh.now, sessionID, entry.id);
        }),
      );
    }
  };

  const run = async () => {
    const choice = current();
    if (!choice) return;
    await serial(globalWrite, async () => {
      const now = current();
      if (!now || folder(choice) !== folder(now)) return;
      const history = records(now);
      const overdue = history.switches.find(
        (row) => row.returnAt && row.returnAt <= Date.now() && row.phase !== "undoing" && occupied(row),
      );
      if (overdue) saveRecords(now, reverse(history, overdue));
    });
    const history = records(choice);
    const entry =
      history.switches.find((row) => row.phase === "undoing") ??
      history.switches.findLast((row) => row.phase === "applying");
    if (!entry) return aligned.retry(choice);
    if (entry.phase === "applying") await apply(choice, entry);
    else await undo(choice, entry);
    await serial(globalWrite, async () => {
      const fresh = pending(choice, entry);
      if (!fresh) return;
      const finished: Switch =
        entry.phase === "applying"
          ? { ...fresh.row, phase: "active" }
          : { ...fresh.row, phase: "undone", undoneAt: Date.now() };
      saveRecords(fresh.now, update(fresh.history, finished));
    });
    if (entry.phase === "undoing") void aligned.sweep();
    schedule();
  };

  const snapshot = async ({
    roots = [],
    switchID,
  }: {
    roots?: readonly string[];
    switchID?: string;
  }): Promise<Switches | null> => {
    if (!current() || !aligned.supported()) return null;
    const [rows, waitFor] = await Promise.all([aligned.managed(roots), switchID ? [] : waiting(ctx)]);
    const choice = current();
    if (!choice) return null;
    const history = records(choice);
    const recent = Date.now() - duration["1d"];
    const entries = switchID
      ? history.switches.filter((row) => row.id === switchID)
      : history.switches.filter((row, index) => {
          if (row.retired) return false;
          if (index === 0 || occupied(row)) return true;
          return row.phase === "undone" && (row.undoneAt ?? row.at) >= recent;
        });
    const ids = [
      ...new Set(
        entries.flatMap((row) => (row.phase === "undone" ? [] : row.sessions.map(({ sessionID }) => sessionID))),
      ),
    ];
    const submitted = ids.length ? await roster(store, ids) : [];
    if (current()?.revision !== choice.revision || records(choice).revision !== history.revision) return null;
    const next = Object.fromEntries(
      rows.map(({ id, held }) => {
        const { pick } = stored(choice, id);
        const owner = source(pick);
        return [
          id,
          { revision: pick?.revision ?? choice.revision, ...(owner && { switch: owner }), ...(held && { held }) },
        ];
      }),
    );
    const actual = new Map(
      submitted.map(({ id, model }) => {
        const owner = next[id] ? next[id].switch : source(stored(choice, id).pick);
        return [id, { owner, model: model ? decodeModel(model) : undefined }];
      }),
    );
    return {
      defaultRevision: choice.revision,
      revision: history.revision,
      records: entries.map((row) => count(row, actual)),
      waitFor,
      next,
    };
  };

  const worker = { run, fail };
  return {
    start() {
      state.sites.add(worker);
      if (state.sites.size === 1) schedule();
      return () => {
        state.sites.delete(worker);
        if (!state.sites.size) clearTimeout(state.timer);
      };
    },
    handlers: {
      modelSwitches: snapshot,
      switchModels: async (input: Batch, context: Context) => {
        await aligned.ready();
        return change(input, context, aligned.supported() ? await models(ctx) : undefined);
      },
      undoModels: (input: Undo, context: Context) => change(input, context),
    },
  };
}
