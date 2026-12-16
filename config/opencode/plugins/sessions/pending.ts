import { Effect } from "effect";
import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import type { Context } from "./source.ts";

const familyPriority = { permission: 0, question: 1, done: 2, park: 3 };
export type Kind = keyof typeof familyPriority;
export type Attention = { kind: Kind; park: boolean };
type Channel = "form" | "permission";
type Owner = { sessionID: string; kind: Kind; directory?: string };
type Requests = Map<string, Owner>;
type Ref = { readonly id: string; readonly sessionID: string; readonly metadata?: Readonly<Record<string, unknown>> };
type Scan = {
  controller: AbortController;
  changes: Map<string, Owner | undefined>;
  settled: Set<string>;
  recheck?: boolean;
};

const key = (channel: Channel, { sessionID, id }: Ref) => `${channel}\0${sessionID}\0${id}`;

export function formKind(form: Ref) {
  const kind = form.metadata?.kind;
  return kind === "done" || kind === "park" ? kind : "question";
}

export function strongest(current: Attention | undefined, next: Kind): Attention {
  const kind = !current || familyPriority[next] < familyPriority[current.kind] ? next : current.kind;
  return { kind, park: next === "park" || !!current?.park };
}

function classify(channel: Channel, ref: Ref, directory?: string): Owner {
  return { sessionID: ref.sessionID, kind: channel === "form" ? formKind(ref) : channel, directory };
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
    const channel = owner.kind === "permission" ? "permission" : "form";
    if (owner.directory && failed[channel].has(owner.directory)) found.set(id, owner);
  }
  for (const [id, owner] of found) {
    if (!scan.settled.has(owner.sessionID) || owner.kind !== "permission") continue;
    found.delete(id);
    scan.recheck = true;
  }
  for (const [id, owner] of scan.changes) apply(found, id, owner);
  return found;
}

function settleScan(scan: Scan, sessionID: string) {
  scan.settled.add(sessionID);
  for (const [id, owner] of scan.changes) {
    if (owner?.sessionID !== sessionID || owner.kind !== "permission") continue;
    scan.changes.delete(id);
    scan.recheck = true;
  }
}

export function pending({ client, data }: Context, loading: Promise<void>) {
  const [requests, setRequests] = createSignal<Requests | null>();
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
      if (!result) {
        setRequests((known) => known ?? null);
        return;
      }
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
    const affected = (owner?: Owner) => owner?.sessionID === event.sessionID && owner.kind === "permission";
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
  return createMemo(() => {
    const known = requests();
    if (!known) return known;
    const roots = new Map<string, Attention>();
    for (const { sessionID, kind } of known.values()) {
      const root = data.session.root(sessionID);
      roots.set(root, strongest(roots.get(root), kind));
    }
    return roots;
  });
}
