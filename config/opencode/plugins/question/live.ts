import type { Plugin } from "@opencode/plugin/tui";
import { Option, Schema } from "effect";
import { batch } from "solid-js";
import { createStore, reconcile, type SetStoreFunction } from "solid-js/store";
import { api, Lost, type Answer, type Row } from "./rpc.ts";
import { vouched } from "./sent.ts";

type Context = Plugin.Context;
export type Reply = Pick<Answer, "choices" | "text" | "images">;
export const required = (row: Row) => row.wait || row.blocking;

const DAY = 24 * 60 * 60_000;
const RETRY_MS = 5_000;
export const TAP_GUARD_MS = 350;

function dismissal(row: Row) {
  if (row.secret) return {};
  if (row.terminal) return { why: "Dismissed. Don't run it another way, and don't ask again." };
  return {
    why: "Not important to Cullyn. Decide it yourself if you're allowed to, otherwise leave it. Don't ask again.",
  };
}

export type Group = {
  readonly asker: string;
  readonly title: string;
  readonly child: boolean;
  readonly rows: readonly Row[];
};

export type Receipt =
  | { readonly kind: "closed"; readonly row: Row }
  | { readonly kind: "lost"; readonly row: Row; readonly lost: Lost; readonly winner: string }
  | { readonly kind: "gone"; readonly id: string; readonly header: string };

type TreeState = {
  rows: Row[];
  selection?: { id: string; manual: boolean };
  picked: Record<string, string[] | undefined>;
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

function nextReceipt(prev: Receipt | undefined, selected: Row | undefined, incoming: Row[]): Receipt | undefined {
  if (prev?.kind === "gone" || (prev?.kind === "lost" && selected?.state !== "open")) return prev;
  if (selected?.state === "closed") return { kind: "closed", row: selected };
  if (prev?.kind !== "closed" || selected?.state === "answered") return;
  return incoming.some((row) => row.id === prev.row.id && row.state === "closed") ? prev : undefined;
}

function leading(rows: readonly Row[]) {
  if (rows.some((row) => row.blocking)) return rows.filter((row) => row.blocking);
  if (rows.some((row) => row.wait)) return rows.filter((row) => row.wait);
  return rows;
}

function mergeSelection(prev: TreeState, incoming: Row[], root: string) {
  const { selection } = prev;
  const selected = incoming.find((row) => row.id === selection?.id);
  const receipt = nextReceipt(prev.receipt, selected, incoming);
  if (
    receipt?.kind === "lost" ||
    (selected?.state === "open" && (selection?.manual || prev.picked[selected.id]?.length))
  ) {
    return { selection, receipt };
  }
  const candidates = leading(flatOpen(incoming, root));
  if (candidates.some((row) => row.id === selection?.id)) return { selection, receipt };
  const before = flatOpen(prev.rows, root);
  const index = before.findIndex((row) => row.id === selection?.id);
  const next = pickNextOpen(before, index, candidates);
  return { selection: next && { id: next.id, manual: false }, receipt };
}

type StoreEnv = {
  readonly context: Context;
  readonly rpc: ReturnType<typeof rpcClient>;
  readonly setTrees: SetStoreFunction<Record<string, TreeState>>;
  readonly load: (root: string) => Promise<void>;
  readonly splice: (root: string, updated: Row) => void;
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
    env.setTrees(root, "selection", { id: row.id, manual: false });
    env.setTrees(root, "receipt", { kind: "lost", row, lost: shaped.data, winner });
    void env.load(root);
    return;
  }
  if (shaped?.type === "gone") {
    env.setTrees(root, "selection", undefined);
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
  const [busy, setBusy] = createStore<Record<string, true | undefined>>({});

  const guardTap = (id: string) => {
    const now = Date.now();
    if (busy[id] || now - lastActionAt < TAP_GUARD_MS) return false;
    lastActionAt = now;
    setBusy(id, true);
    return true;
  };

  const update = async (sessionID: string, row: Row, action: "answer" | "close" | "reopen", reply?: Reply) => {
    if (row.state !== (action === "reopen" ? "closed" : "open") || !guardTap(row.id)) return false;
    const root = env.rootOf(sessionID);
    try {
      const { question } = await vouched(
        {
          ...(action === "close" ? dismissal(row) : reply),
          id: row.id,
          session: row.asker,
          via: "tui" as const,
        },
        (input) => env.rpc[action](input, locationOf(env.context, root)),
      );
      env.splice(root, question);
      return true;
    } catch (error) {
      reportActionError(env, root, row, error);
      return false;
    } finally {
      setBusy(row.id, undefined);
    }
  };

  return {
    busy: (id: string) => !!busy[id],
    answer: (sessionID: string, row: Row, reply: Reply) => update(sessionID, row, "answer", reply),
    dismiss: (sessionID: string, row: Row) => update(sessionID, row, "close"),
    reopen: (sessionID: string, row: Row) => update(sessionID, row, "reopen"),
  };
}

function watchEvents(input: {
  readonly context: Context;
  readonly rpc: ReturnType<typeof rpcClient>;
  readonly asked: ReadonlySet<string>;
  readonly load: (root: string) => Promise<void>;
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

  const offs = [
    input.context.data.on("server.connected", reloadAll),
    input.context.data.on("plugin.updated", reloadAll),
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

function activeFromTree(tree: TreeState | undefined): { readonly row?: Row; readonly receipt?: Receipt } {
  if (!tree) return {};
  if (tree.receipt && tree.receipt.kind !== "closed") return { receipt: tree.receipt };
  const row = tree.rows.find((item) => item.id === tree.selection?.id && item.state === "open");
  return { row, receipt: tree.receipt };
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

function cards(context: Context, rootOf: StoreEnv["rootOf"]) {
  const [trees, setTrees] = createStore<Record<string, TreeState>>({});
  const [hidden, update] = context.storage.memory<Record<string, number>>("aside", { initial: {} });
  const aside = (row: Row) => hidden[row.id] === (row.reopened ?? row.at);
  const visible = (rows: Row[]) => rows.filter((row) => !aside(row));

  const apply = (root: string, incoming: Row[]) => {
    batch(() => {
      const current = trees[root] ?? { rows: [], picked: {} };
      if (!trees[root]) setTrees(root, current);
      update((ids) => {
        for (const row of incoming) if (row.state !== "open") delete ids[row.id];
      });
      const next = mergeSelection(current, visible(incoming), root);
      for (const id of Object.keys(current.picked)) {
        const prior = current.rows.find((row) => row.id === id);
        if (!incoming.some((row) => row.id === id && row.state === "open" && row.reopened === prior?.reopened))
          setTrees(root, "picked", id, undefined);
      }
      setTrees(root, "rows", reconcile(incoming, { key: "id" }));
      setTrees(root, "selection", next.selection);
      setTrees(root, "receipt", next.receipt);
    });
  };

  const select = (sessionID: string, id?: string) => {
    const root = rootOf(sessionID);
    const tree = trees[root];
    if (!tree) return;
    batch(() => {
      if (id)
        update((ids) => {
          delete ids[id];
        });
      const first = id ?? activeFromTree(tree).row?.id ?? leading(flatOpen(visible(tree.rows), root))[0]?.id;
      setTrees(root, { selection: first ? { id: first, manual: !!id } : undefined, receipt: undefined });
    });
  };

  const hide = (sessionID: string, row: Row) => {
    const root = rootOf(sessionID);
    const tree = trees[root];
    if (activeFromTree(tree).row?.id !== row.id) return;
    batch(() => {
      update((ids) => {
        ids[row.id] = row.reopened ?? row.at;
      });
      setTrees(root, mergeSelection(tree, visible(tree.rows), root));
    });
  };

  return { trees, setTrees, apply, select, hide, aside };
}

export function live(context: Context) {
  const rpc = rpcClient(context);
  const asked = new Set<string>();
  const tickets = new Map<string, number>();
  const loading = new Map<string, number>();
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
      apply(root, incoming);
    } catch (error) {
      if (tickets.get(root) !== ticket || watcher.signal.aborted) return;
      reportLoadError(context, failures, error);
    } finally {
      if (loading.get(root) === ticket) loading.delete(root);
    }
  };

  const watcher = watchEvents({ context, rpc, asked, load });

  const rootOf = (sessionID: string) => {
    const root = context.data.session.root(sessionID);
    if (!asked.has(root)) {
      asked.add(root);
      void load(root);
    }
    return root;
  };

  const { trees, setTrees, apply, select, hide, aside } = cards(context, rootOf);
  const splice = (root: string, updated: Row) => {
    const superseded = loading.has(root);
    nextTicket(root);
    const next = replaceRow(trees[root]?.rows ?? [], updated);
    batch(() => {
      apply(root, next);
      if (updated.state === "open") {
        setTrees(root, "selection", { id: updated.id, manual: true });
        setTrees(root, "receipt", undefined);
      }
    });
    if (superseded) void load(root);
  };

  const actions = createActions({ context, rpc, setTrees, load, splice, rootOf });

  return {
    loaded: (sessionID: string) => !!trees[rootOf(sessionID)],
    rows: (sessionID: string) => trees[rootOf(sessionID)]?.rows ?? [],
    groups: (sessionID: string) => groupRows(trees[rootOf(sessionID)]?.rows ?? [], rootOf(sessionID)),
    open: (sessionID: string) => flatOpen(trees[rootOf(sessionID)]?.rows ?? [], rootOf(sessionID)),
    active: (sessionID: string) => activeFromTree(trees[rootOf(sessionID)]),
    picked: (sessionID: string, id: string) => trees[rootOf(sessionID)]?.picked[id] ?? [],
    togglePick: (sessionID: string, id: string, label: string) => {
      const root = rootOf(sessionID);
      const current = trees[root]?.selection;
      if (current?.id !== id) return;
      const picked = trees[root]?.picked[id] ?? [];
      const next = picked.includes(label) ? picked.filter((item) => item !== label) : [...picked, label];
      setTrees(root, "picked", id, next);
    },
    select,
    hide,
    aside,
    ...actions,
    dispose: watcher.stop,
  };
}

export type LiveStore = ReturnType<typeof live>;
