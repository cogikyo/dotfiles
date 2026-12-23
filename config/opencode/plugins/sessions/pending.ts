import { Effect } from "effect";
import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { headers } from "../publish/offer.ts";
import { api as questionApi, type Row as QuestionRow } from "../question/rpc.ts";
import type { Context } from "./source.ts";

export const kinds = ["done", "permission", "publish", "workflow", "park", "question", "stop"] as const;
export type Kind = (typeof kinds)[number];
export type Attention = { readonly counts: Partial<Record<Kind, number>>; readonly variants: readonly string[] };
type Channel = "form" | "permission";
type Owner = { sessionID: string; channel: Channel; kind: Kind; variants: readonly string[]; directory?: string };
type Requests = Map<string, Owner>;
type Ref = {
  readonly id: string;
  readonly sessionID: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly fields?: readonly { readonly title?: string }[];
};
type Scan = {
  controller: AbortController;
  changes: Map<string, Owner | undefined>;
  settled: Set<string>;
  recheck?: boolean;
};

const key = (channel: Channel, { sessionID, id }: Ref) => `${channel}\0${sessionID}\0${id}`;
const needsAttention = (row: QuestionRow) =>
  row.state === "open" && (row.blocking || row.approval || row.terminal !== undefined);

export function formKind(form: Ref) {
  const kind = form.metadata?.kind;
  if (kind === "approve") return "permission";
  return kind === "done" || kind === "publish" || kind === "workflow" || kind === "park" ? kind : "question";
}

const labels = new Set<string>(Object.values(headers));

export function variants(form: Ref) {
  if (formKind(form) !== "publish") return [];
  return (form.fields ?? []).flatMap(({ title }) => (title && labels.has(title) ? [title] : []));
}

export function tally(current: Attention | undefined, kind: Kind, found: readonly string[] = [], count = 1): Attention {
  return {
    counts: { ...current?.counts, [kind]: (current?.counts[kind] ?? 0) + count },
    variants: [...new Set([...(current?.variants ?? []), ...found])],
  };
}

export const lead = (attention?: Attention, filter?: Kind) =>
  filter && attention?.counts[filter] ? filter : kinds.find((kind) => attention?.counts[kind]);

export const total = (attention?: Attention) =>
  Object.values(attention?.counts ?? {}).reduce((sum, count) => sum + count, 0);

function classify(channel: Channel, ref: Ref, directory?: string): Owner {
  const kind = channel === "form" ? formKind(ref) : channel;
  return { sessionID: ref.sessionID, channel, kind, variants: variants(ref), directory };
}

function apply(requests: Requests, id: string, owner?: Owner) {
  if (owner) requests.set(id, owner);
  else requests.delete(id);
}

async function snapshot(client: Context["client"], signal: AbortSignal) {
  const locations = await client.debug.location.list({ signal });
  const directories = new Set(locations.map(({ directory }) => directory));
  const failed = { permission: new Set(directories), form: new Set(directories) };
  const found: Requests = new Map();
  const add = (directory: string, channel: Channel, requests: readonly Ref[]) => {
    if (signal.aborted) return;
    failed[channel].delete(directory);
    for (const request of requests) {
      if (request.sessionID !== "global") found.set(key(channel, request), classify(channel, request, directory));
    }
  };
  await Effect.runPromise(
    Effect.forEach(
      directories,
      (directory) =>
        Effect.promise(async () => {
          const input = { location: { directory } };
          await Promise.allSettled([
            client.permission.request.list(input, { signal }).then(({ data }) => add(directory, "permission", data)),
            client.form.list(input, { signal }).then(({ data }) => add(directory, "form", data)),
          ]);
        }),
      { concurrency: 4, discard: true },
    ),
    { signal },
  ).catch((error) => {
    if (!signal.aborted) throw error;
  });
  if (directories.size && failed.permission.size + failed.form.size === 2 * directories.size) return;
  return { found, failed };
}

function reconcile(
  { found, failed }: NonNullable<Awaited<ReturnType<typeof snapshot>>>,
  known: Requests | null | undefined,
  scan: Scan,
) {
  for (const [id, owner] of known ?? []) {
    if (owner.directory && failed[owner.channel].has(owner.directory)) found.set(id, owner);
  }
  for (const [id, owner] of found) {
    if (!scan.settled.has(owner.sessionID) || owner.channel !== "permission") continue;
    found.delete(id);
    scan.recheck = true;
  }
  for (const [id, owner] of scan.changes) apply(found, id, owner);
  return found;
}

function settleScan(scan: Scan, sessionID: string) {
  scan.settled.add(sessionID);
  for (const [id, owner] of scan.changes) {
    if (owner?.sessionID !== sessionID || owner.channel !== "permission") continue;
    scan.changes.delete(id);
    scan.recheck = true;
  }
}

export function watchLedger({ client, data }: Context, loading: Promise<void>) {
  const [counts, setCounts] = createSignal(new Map<string, number>());
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const load = async (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    controller?.abort();
    const current = new AbortController();
    controller = current;
    try {
      const [result] = await Promise.all([
        client
          .rpc(questionApi)
          .list({}, { signal: AbortSignal.any([current.signal, AbortSignal.timeout(5000)]) })
          .catch(() => undefined),
        loading,
      ]);
      if (current.signal.aborted || !result) return;
      const next = new Map<string, number>();
      for (const row of result.questions) {
        if (!needsAttention(row)) continue;
        const root = row.root ?? data.session.root(row.asker);
        next.set(root, (next.get(root) ?? 0) + 1);
      }
      setCounts(next);
    } finally {
      if (controller === current) controller = undefined;
    }
  };

  const refresh = () => void load();
  const offs = [
    data.on("server.connected", refresh),
    data.on("plugin.updated", refresh),
    data.on(`rpc.${questionApi.id}.changed`, () => {
      timer ??= setTimeout(refresh, 300);
    }),
  ];
  refresh();
  onCleanup(() => {
    clearTimeout(timer);
    controller?.abort();
    offs.forEach((off) => off());
  });
  return { counts, refresh };
}

function combineRoots(
  known: Requests | null | undefined,
  extra: ReadonlyMap<string, number>,
  rootOf: (sessionID: string) => string,
) {
  if (known === undefined) return undefined;
  if (known === null && !extra.size) return null;
  const roots = new Map<string, Attention>();
  for (const owner of known?.values() ?? []) {
    const root = rootOf(owner.sessionID);
    roots.set(root, tally(roots.get(root), owner.kind, owner.variants));
  }
  for (const [root, count] of extra) roots.set(root, tally(roots.get(root), "question", [], count));
  return roots;
}

export function pending(context: Context, loading: Promise<void>) {
  const { client, data } = context;
  const [requests, setRequests] = createSignal<Requests | null>();
  const ledger = watchLedger(context, loading);
  let scan: Scan | undefined;
  const load = async (): Promise<void> => {
    scan?.controller.abort();
    const current: Scan = { controller: new AbortController(), changes: new Map(), settled: new Set() };
    scan = current;
    const { controller } = current;
    try {
      const [result] = await Promise.all([
        snapshot(client, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])).catch(() => undefined),
        loading,
      ]);
      if (controller.signal.aborted) return;
      if (!result) return void setRequests((known) => known ?? null);
      setRequests(reconcile(result, untrack(requests), current));
      if (current.recheck) void load();
    } finally {
      if (scan === current) scan = undefined;
    }
  };
  const change = (channel: Channel, ref: Ref, added: boolean, directory?: string) => {
    if (ref.sessionID === "global") return;
    const id = key(channel, ref);
    const owner = added ? classify(channel, ref, directory) : undefined;
    scan?.changes.set(id, owner);
    setRequests((known) => {
      if (!known) return known;
      const next = new Map(known);
      apply(next, id, owner);
      return next;
    });
  };
  const settle = ({ data: event }: { data: { sessionID: string } }) => {
    const affected = (owner?: Owner) => owner?.sessionID === event.sessionID && owner.channel === "permission";
    if (scan) settleScan(scan, event.sessionID);
    const known = untrack(requests);
    if (!known?.values().some(affected)) return;
    setRequests(new Map(known.entries().filter(([, owner]) => !affected(owner))));
    if (!scan) void load();
  };
  const offs = [
    data.on("server.connected", () => void load()),
    data.on("form.created", (event) => change("form", event.data.form, true, event.location?.directory)),
    data.on("form.replied", (event) => change("form", event.data, false)),
    data.on("form.cancelled", (event) => change("form", event.data, false)),
    data.on("permission.asked", (event) => change("permission", event.data, true, event.location?.directory)),
    data.on("permission.replied", ({ data: event }) =>
      change("permission", { sessionID: event.sessionID, id: event.requestID }, false),
    ),
    data.on("session.execution.interrupted", settle),
    data.on("session.execution.failed", settle),
    data.on("session.execution.succeeded", settle),
    data.on("session.deleted", settle),
  ];
  void load();
  onCleanup(() => {
    scan?.controller.abort();
    offs.forEach((off) => off());
  });
  return {
    roots: createMemo(() => combineRoots(requests(), ledger.counts(), (id) => data.session.root(id))),
    refresh() {
      void load();
      ledger.refresh();
    },
  };
}
