import type { Plugin } from "@opencode/plugin/tui";
import { Option, Schema } from "effect";
import { batch } from "solid-js";
import { createStore, reconcile, type SetStoreFunction } from "solid-js/store";
import { createCalmTimer, nextBlockingDelay } from "./calm.ts";
import { api, Lost, type Row } from "./rpc.ts";

type Context = Plugin.Context;

const DAY = 24 * 60 * 60_000;
const RETRY_MS = 5_000;
const TAP_GUARD_MS = 350;

export type Group = {
  readonly asker: string;
  readonly title: string;
  readonly child: boolean;
  readonly rows: readonly Row[];
};

export type Receipt =
  | { readonly kind: "settled"; readonly row: Row }
  | { readonly kind: "lost"; readonly row: Row; readonly lost: Lost; readonly winner: string }
  | { readonly kind: "gone"; readonly id: string; readonly header: string };

type TreeState = {
  rows: Row[];
  selectedID?: string;
  receipt?: Receipt;
};

const RpcErrorSchema = Schema.Struct({
  type: Schema.String,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
});
const decodeRpcError = Schema.decodeUnknownOption(RpcErrorSchema);
const isLost = Schema.is(Lost);
const rpcClient = (context: Context) => context.client.rpc(api);

export function winnerLabel(context: Context, by: string, via?: string) {
  if (by === "user") return via === "phone" ? "you (phone)" : "you at the desk";
  if (!by) return "answered elsewhere";
  const session = context.data.session.get(by);
  return session?.title?.trim() || "another session";
}

export function formatOutcome(settled: NonNullable<Row["settled"]> | Lost, state: Row["state"]) {
  if (state === "closed") return settled.why ? `Dismissed (${settled.why})` : "Dismissed";
  const parts = [...(settled.choices ?? []), ...(settled.text ? [settled.text] : [])];
  if ("images" in settled && settled.images) {
    parts.push(`${settled.images} image${settled.images === 1 ? "" : "s"}`);
  }
  return parts.length ? `Answered: ${parts.join(", ")}` : "Answered";
}

export function groupRows(rows: readonly Row[], root: string): Group[] {
  const open = rows.filter((row) => row.state === "open");
  const rootRows = open.filter((row) => row.asker === root && !row.parent);
  const childMap = new Map<string, { title: string; rows: Row[] }>();
  for (const row of open) {
    if (row.asker === root && !row.parent) continue;
    const entry = childMap.get(row.asker) ?? { title: row.title, rows: [] };
    entry.rows.push(row);
    childMap.set(row.asker, entry);
  }
  const groups: Group[] = [];
  if (rootRows.length) {
    groups.push({ asker: root, title: rootRows[0]?.title ?? root, child: false, rows: rootRows });
  }
  for (const [asker, entry] of childMap) {
    groups.push({ asker, title: entry.title, child: true, rows: entry.rows });
  }
  return groups;
}

export function flatOpen(rows: readonly Row[], root: string): Row[] {
  return groupRows(rows, root).flatMap((group) => group.rows);
}

function nextReceipt(prev: TreeState | undefined, selected: Row | undefined): Receipt | undefined {
  if (prev?.receipt?.kind === "gone") return prev.receipt;
  if (prev?.receipt?.kind === "lost" && selected?.state !== "open") return prev.receipt;
  if (selected && selected.state !== "open") return { kind: "settled", row: selected };
  return undefined;
}

function mergeSelection(prev: TreeState | undefined, incoming: Row[], root: string) {
  const selected = prev?.selectedID ? incoming.find((row) => row.id === prev.selectedID) : undefined;
  const receipt = nextReceipt(prev, selected);
  const fallback = receipt ? prev?.selectedID : flatOpen(incoming, root)[0]?.id;
  return { selectedID: selected?.id ?? fallback, receipt };
}

type StoreEnv = {
  readonly context: Context;
  readonly rpc: ReturnType<typeof rpcClient>;
  readonly trees: Record<string, TreeState>;
  readonly setTrees: SetStoreFunction<Record<string, TreeState>>;
  readonly inFlight: Set<string>;
  readonly load: (root: string) => Promise<void>;
  readonly splice: (root: string, updated: Row) => { readonly rows: Row[]; readonly superseded: boolean };
  readonly rootOf: (sessionID: string) => string;
};

function locationOf(context: Context, root: string) {
  const dir = context.data.session.get(root)?.location.directory;
  return dir ? { location: { directory: dir } } : undefined;
}

function reportActionError(env: StoreEnv, root: string, row: Row, error: unknown) {
  const shaped = Option.getOrUndefined(decodeRpcError(error));
  if (shaped?.type === "lost" && isLost(shaped.data)) {
    const winner = winnerLabel(env.context, shaped.data.by, shaped.data.via);
    env.setTrees(root, "selectedID", row.id);
    env.setTrees(root, "receipt", { kind: "lost", row, lost: shaped.data, winner });
    void env.load(root);
    return;
  }
  if (shaped?.type === "gone") {
    env.setTrees(root, "selectedID", undefined);
    env.setTrees(root, "receipt", { kind: "gone", id: row.id, header: row.header });
    void env.load(root);
    return;
  }
  env.context.ui.toast.show({
    title: "Question failed",
    message: shaped?.message ?? (error instanceof Error ? error.message : String(error)),
    variant: "error",
  });
}

function pickNextOpen(beforeOpen: readonly Row[], beforeIndex: number, remaining: readonly Row[]) {
  if (beforeIndex < 0) return remaining[0];
  return (
    beforeOpen.slice(beforeIndex + 1).find((item) => remaining.some((open) => open.id === item.id)) ?? remaining[0]
  );
}

function createActions(env: StoreEnv) {
  let lastActionAt = 0;

  const guardTap = (id: string) => {
    const now = Date.now();
    if (env.inFlight.has(id) || now - lastActionAt < TAP_GUARD_MS) return false;
    lastActionAt = now;
    env.inFlight.add(id);
    return true;
  };

  const answer = async (sessionID: string, row: Row, choices: readonly string[]) => {
    if (row.state !== "open" || !choices.length || !guardTap(row.id)) return;
    const root = env.rootOf(sessionID);
    const beforeOpen = flatOpen(env.trees[root]?.rows ?? [], root);
    const beforeIndex = beforeOpen.findIndex((item) => item.id === row.id);
    try {
      const { question } = await env.rpc.answer(
        { id: row.id, session: row.asker, choices: [...choices], via: "tui" },
        locationOf(env.context, root),
      );
      let superseded = false;
      batch(() => {
        const applied = env.splice(root, question);
        superseded = applied.superseded;
        const after = pickNextOpen(beforeOpen, beforeIndex, flatOpen(applied.rows, root));
        env.setTrees(root, "selectedID", after ? after.id : question.id);
        env.setTrees(root, "receipt", after ? undefined : { kind: "settled", row: question });
      });
      if (superseded) void env.load(root);
    } catch (error) {
      reportActionError(env, root, row, error);
    } finally {
      env.inFlight.delete(row.id);
    }
  };

  const dismiss = async (sessionID: string, row: Row) => {
    if (row.state !== "open" || !guardTap(row.id)) return;
    const root = env.rootOf(sessionID);
    try {
      const { question } = await env.rpc.close(
        { id: row.id, session: row.asker, via: "tui" },
        locationOf(env.context, root),
      );
      let superseded = false;
      batch(() => {
        superseded = env.splice(root, question).superseded;
        env.setTrees(root, "selectedID", question.id);
        env.setTrees(root, "receipt", { kind: "settled", row: question });
      });
      if (superseded) void env.load(root);
    } catch (error) {
      reportActionError(env, root, row, error);
    } finally {
      env.inFlight.delete(row.id);
    }
  };

  const reopen = async (sessionID: string, row: Row) => {
    if (row.state !== "closed" || !guardTap(row.id)) return;
    const root = env.rootOf(sessionID);
    try {
      const { question } = await env.rpc.reopen(
        { id: row.id, session: row.asker, via: "tui" },
        locationOf(env.context, root),
      );
      let superseded = false;
      batch(() => {
        superseded = env.splice(root, question).superseded;
        env.setTrees(root, "selectedID", question.id);
        env.setTrees(root, "receipt", undefined);
      });
      if (superseded) void env.load(root);
    } catch (error) {
      reportActionError(env, root, row, error);
    } finally {
      env.inFlight.delete(row.id);
    }
  };

  return { answer, dismiss, reopen };
}

function createPoller(context: Context, onDue: (root: string) => void) {
  const timers = new Map<string, ReturnType<typeof createCalmTimer>>();

  const schedule = (root: string, rows: readonly Row[], preserveEarlier = false) => {
    const delay = nextBlockingDelay((id) => context.data.session.get?.(id), rows);
    if (delay === undefined) {
      timers.get(root)?.stop();
      timers.delete(root);
      return;
    }
    let timer = timers.get(root);
    if (!timer) {
      timer = createCalmTimer(() => onDue(root));
      timers.set(root, timer);
    }
    timer.arm(delay, preserveEarlier);
  };

  const clear = () => {
    for (const timer of timers.values()) timer.stop();
    timers.clear();
  };

  return { schedule, clear };
}

function watchEvents(input: {
  readonly context: Context;
  readonly rpc: ReturnType<typeof rpcClient>;
  readonly asked: ReadonlySet<string>;
  readonly trees: Record<string, TreeState>;
  readonly load: (root: string) => Promise<void>;
  readonly schedule: (root: string, rows: readonly Row[], preserveEarlier?: boolean) => void;
}) {
  const stop = new AbortController();

  const follow = async (): Promise<void> => {
    try {
      for await (const event of input.rpc.events.subscribe("changed", { signal: stop.signal })) {
        if (input.asked.has(event.data.root)) void input.load(event.data.root);
      }
    } catch {
      if (stop.signal.aborted) return;
    }
    if (stop.signal.aborted) return;
    await Bun.sleep(RETRY_MS);
    if (stop.signal.aborted) return;
    for (const root of input.asked) void input.load(root);
    return follow();
  };

  const reloadAll = () => {
    for (const root of input.asked) void input.load(root);
  };

  const onIdle = ({ data }: { readonly data: { readonly sessionID: string } }) => {
    const root = input.context.data.session.root(data.sessionID);
    const list = input.asked.has(root) ? (input.trees[root]?.rows ?? []) : [];
    if (list.some((row) => row.state === "open" && row.wait && !row.blocking)) input.schedule(root, list, true);
  };

  const offs = [
    input.context.data.on("server.connected", reloadAll),
    input.context.data.on("plugin.updated", reloadAll),
    input.context.data.on("session.execution.succeeded", onIdle),
    input.context.data.on("session.execution.failed", onIdle),
    input.context.data.on("session.execution.interrupted", onIdle),
  ];

  void follow();
  return {
    signal: stop.signal,
    stop: () => {
      stop.abort();
      offs.forEach((off) => off());
    },
  };
}

function activeFromTree(tree: TreeState | undefined, root: string): { readonly row?: Row; readonly receipt?: Receipt } {
  if (!tree) return {};
  if (tree.receipt) return { receipt: tree.receipt };
  const found = tree.selectedID ? tree.rows.find((row) => row.id === tree.selectedID) : undefined;
  if (found) return found.state === "open" ? { row: found } : { receipt: { kind: "settled", row: found } };
  const first = flatOpen(tree.rows, root)[0];
  return first ? { row: first } : {};
}

function reportLoadError(context: Context, failures: Set<string>, error: unknown) {
  const shaped = Option.getOrUndefined(decodeRpcError(error));
  if (shaped?.type === "rpc.method_not_found" || shaped?.type === "rpc.unavailable") return;
  const text = error instanceof Error ? error.message : JSON.stringify(error);
  if (failures.has(text)) return;
  failures.add(text);
  context.ui.toast.show({ title: "Questions", message: text, variant: "warning" });
}

function replaceRow(current: readonly Row[], updated: Row) {
  return current.some((item) => item.id === updated.id)
    ? current.map((item) => (item.id === updated.id ? updated : item))
    : [...current, updated];
}

function applyLoaded(
  setTrees: SetStoreFunction<Record<string, TreeState>>,
  trees: Record<string, TreeState>,
  root: string,
  incoming: Row[],
) {
  batch(() => {
    if (!trees[root]) setTrees(root, { rows: [] });
    const next = mergeSelection(trees[root], incoming, root);
    setTrees(root, "rows", reconcile(incoming, { key: "id" }));
    setTrees(root, "selectedID", next.selectedID);
    setTrees(root, "receipt", next.receipt);
  });
}

export function live(context: Context) {
  const rpc = rpcClient(context);
  const [trees, setTrees] = createStore<Record<string, TreeState>>({});
  const asked = new Set<string>();
  const tickets = new Map<string, number>();
  const loading = new Map<string, number>();
  const inFlight = new Set<string>();
  const failures = new Set<string>();

  const nextTicket = (root: string) => {
    const ticket = (tickets.get(root) ?? 0) + 1;
    tickets.set(root, ticket);
    return ticket;
  };

  const load = async (root: string): Promise<void> => {
    const ticket = nextTicket(root);
    loading.set(root, ticket);
    try {
      const result = await rpc.list({ root, since: Date.now() - DAY }, locationOf(context, root));
      if (tickets.get(root) !== ticket || watcher.signal.aborted) return;
      failures.clear();
      const incoming = [...result.questions];
      applyLoaded(setTrees, trees, root, incoming);
      poller.schedule(root, incoming);
    } catch (error) {
      if (tickets.get(root) !== ticket || watcher.signal.aborted) return;
      reportLoadError(context, failures, error);
    } finally {
      if (loading.get(root) === ticket) loading.delete(root);
    }
  };

  const poller = createPoller(context, (root) => {
    if (asked.has(root)) void load(root);
  });
  const watcher = watchEvents({ context, rpc, asked, trees, load, schedule: poller.schedule });

  const rootOf = (sessionID: string) => {
    const root = context.data.session.root(sessionID);
    if (!asked.has(root)) {
      asked.add(root);
      void load(root);
    }
    return root;
  };

  const splice = (root: string, updated: Row) => {
    const superseded = loading.has(root);
    nextTicket(root);
    if (!trees[root]) setTrees(root, { rows: [] });
    const next = replaceRow(trees[root]?.rows ?? [], updated);
    setTrees(root, "rows", reconcile(next, { key: "id" }));
    poller.schedule(root, next);
    return { rows: next, superseded };
  };

  const actions = createActions({ context, rpc, trees, setTrees, inFlight, load, splice, rootOf });

  const select = (sessionID: string, id: string | undefined) => {
    const root = rootOf(sessionID);
    if (!trees[root]) setTrees(root, { rows: [] });
    batch(() => {
      setTrees(root, "selectedID", id);
      setTrees(root, "receipt", undefined);
    });
  };

  return {
    rows: (sessionID: string) => trees[rootOf(sessionID)]?.rows ?? [],
    groups: (sessionID: string) => groupRows(trees[rootOf(sessionID)]?.rows ?? [], rootOf(sessionID)),
    open: (sessionID: string) => flatOpen(trees[rootOf(sessionID)]?.rows ?? [], rootOf(sessionID)),
    active: (sessionID: string) => activeFromTree(trees[rootOf(sessionID)], rootOf(sessionID)),
    select,
    ...actions,
    busy: (id: string) => inFlight.has(id),
    dispose: () => {
      watcher.stop();
      poller.clear();
    },
  };
}

export type LiveStore = ReturnType<typeof live>;
