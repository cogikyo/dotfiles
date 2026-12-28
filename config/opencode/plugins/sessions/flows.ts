import { createEffect, onCleanup, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { parse } from "../workflow/parse.ts";
import { api, caps } from "../workflow/rpc.ts";
import { settled } from "../workflow/state.ts";
import type { Context } from "./source.ts";

type Marker = { readonly done: number; readonly total: number };

export function reviews(context: Context, roots: () => string[]) {
  const rpc = context.client.rpc(api);
  const [interrupted, setInterrupted] = createStore<Partial<Record<string, true>>>({});
  const issued = new Map<string, string[]>();
  const stop = new AbortController();
  const load = async (rootIDs: string[]) => {
    for (const root of rootIDs) issued.set(root, rootIDs);
    setInterrupted(rootIDs, undefined);
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
    const result = await rpc.reviews({ rootIDs }, { signal }).catch(() => undefined);
    if (!result || signal.aborted) return;
    const current = result.reviews.filter(
      ({ root, status }) => status === "interrupted" && issued.get(root) === rootIDs,
    );
    setInterrupted(
      current.map(({ root }) => root),
      true,
    );
  };
  const read = (ids: string[]) => {
    for (let i = 0; i < ids.length; i += caps.roots) void load(ids.slice(i, i + caps.roots));
  };
  createEffect(() => {
    const current = new Set(roots());
    for (const id of issued.keys()) {
      if (current.has(id)) continue;
      issued.delete(id);
      setInterrupted(id, undefined);
    }
    read([...current].filter((id) => !issued.has(id)));
  });
  const all = () => read([...issued.keys()]);
  const refresh = (root: string) => {
    if (issued.has(root)) void load([root]);
  };
  const offs = [
    rpc.events.on("changed", ({ data }) => refresh(data.root)),
    context.data.on("server.connected", all),
    context.data.on("plugin.updated", all),
    ...(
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
    ).map((type) => context.data.on(type, ({ data }) => refresh(data.sessionID))),
  ];
  onCleanup(() => {
    stop.abort();
    offs.forEach((off) => off());
  });
  return (id: string) => interrupted[id];
}

export function flows(context: Context, roots: () => string[]) {
  const rpc = context.client.rpc(api);
  const [known, setKnown] = createStore<Partial<Record<string, Marker>>>({});
  const issued = new Map<string, AbortController>();
  const load = async (sessionID: string) => {
    issued.get(sessionID)?.abort();
    const request = new AbortController();
    issued.set(sessionID, request);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    const result = await rpc.state({ sessionID }, { signal }).catch(() => undefined);
    if (request.signal.aborted) return;
    if (!result || signal.aborted) issued.delete(sessionID);
    const flow = result?.flow;
    if (!flow || signal.aborted) {
      setKnown(sessionID, undefined);
      return;
    }
    const { steps } = parse(flow.source);
    const finished = steps.filter(({ n }) => settled(flow, n)).length;
    setKnown(sessionID, finished === steps.length ? undefined : { done: finished, total: steps.length });
  };
  const missing = (ids: Iterable<string>) => {
    for (const id of ids) if (!issued.has(id)) void load(id);
  };
  createEffect(() => {
    const current = new Set(roots());
    for (const [id, request] of issued) {
      if (current.has(id)) continue;
      request.abort();
      issued.delete(id);
      setKnown(id, undefined);
    }
    missing(current);
  });
  const offs = [
    rpc.events.on("changed", ({ data }) => {
      if (untrack(roots).includes(data.root)) void load(data.root);
    }),
    context.data.on("server.connected", () => {
      for (const id of untrack(roots)) void load(id);
    }),
    context.data.on("plugin.updated", () => missing(untrack(roots))),
  ];
  onCleanup(() => {
    for (const request of issued.values()) request.abort();
    offs.forEach((off) => off());
  });
  return (sessionID: string) => known[sessionID];
}
