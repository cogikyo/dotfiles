import { batch, createEffect, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import { api, caps, type Summary } from "../workflow/rpc.ts";
import type { Context } from "./source.ts";

type Marker = Pick<Summary, "done" | "total">;
type Read = (ids: string[], current: (id: string) => boolean, signal: AbortSignal) => Promise<void>;

function batches(context: Context, roots: () => string[], read: Read, forget: (id: string) => void) {
  const issued = new Map<string, string[]>();
  const stop = new AbortController();
  const load = (ids: string[]) => {
    for (let i = 0; i < ids.length; i += caps.roots) {
      const group = ids.slice(i, i + caps.roots);
      for (const id of group) issued.set(id, group);
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
      void read(group, (id) => !stop.signal.aborted && issued.get(id) === group, signal);
    }
  };
  createEffect(() => {
    const current = new Set(roots());
    for (const id of issued.keys()) {
      if (current.has(id)) continue;
      issued.delete(id);
      forget(id);
    }
    load([...current].filter((id) => !issued.has(id)));
  });
  const all = () => load([...issued.keys()]);
  const refresh = (root: string) => {
    if (issued.has(root)) load([root]);
  };
  const offs = [
    context.client.rpc(api).events.on("changed", ({ data }) => refresh(data.root)),
    context.data.on("server.connected", all),
    context.data.on("plugin.updated", all),
  ];
  onCleanup(() => {
    stop.abort();
    offs.forEach((off) => off());
  });
  return refresh;
}

export function reviews(context: Context, roots: () => string[]) {
  const rpc = context.client.rpc(api);
  const [interrupted, setInterrupted] = createStore<Partial<Record<string, true>>>({});
  const read: Read = async (rootIDs, current, signal) => {
    setInterrupted(rootIDs, undefined);
    const result = await rpc.reviews({ rootIDs }, { signal }).catch(() => undefined);
    if (!result || signal.aborted) return;
    const found = result.reviews.filter(({ root, status }) => status === "interrupted" && current(root));
    setInterrupted(
      found.map(({ root }) => root),
      true,
    );
  };
  const refresh = batches(context, roots, read, (id) => setInterrupted(id, undefined));
  const offs = (
    [
      "session.inbox.enqueued",
      "session.inbox.delivered",
      "session.inbox.cancelled",
      "session.moved",
      "session.metadata.updated",
      "session.agent.selected",
      "session.renamed",
      "session.revert.staged",
      "session.revert.committed",
      "session.revert.cleared",
      "session.archived",
      "session.deleted",
    ] as const
  ).map((type) => context.data.on(type, ({ data }) => refresh(data.sessionID)));
  onCleanup(() => offs.forEach((off) => off()));
  return (id: string) => interrupted[id];
}

export function flows(context: Context, roots: () => string[]) {
  const rpc = context.client.rpc(api);
  const [known, setKnown] = createStore<Partial<Record<string, Marker>>>({});
  const read: Read = async (rootIDs, current, signal) => {
    const result = await rpc.summaries({ rootIDs }, { signal }).catch(() => undefined);
    if (!result || signal.aborted) return;
    const found = new Set(result.deferred);
    batch(() => {
      for (const { root, done, total } of result.summaries) {
        found.add(root);
        if (current(root)) setKnown(root, done < total ? { done, total } : undefined);
      }
    });
    const confirm = async (sessionID: string) => {
      const state = await rpc.state({ sessionID }, { signal }).catch(() => undefined);
      if (state && !state.flow && current(sessionID) && !signal.aborted) setKnown(sessionID, undefined);
    };
    for (const id of rootIDs) if (known[id] && current(id) && !found.has(id)) void confirm(id);
    const rest = result.deferred.filter(current);
    if (rest.length && rest.length < rootIDs.length) await read(rest, current, signal);
  };
  batches(context, roots, read, (id) => setKnown(id, undefined));
  return (id: string) => known[id];
}
