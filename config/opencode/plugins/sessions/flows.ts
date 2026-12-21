import { createEffect, createSignal, onCleanup } from "solid-js";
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
  const [known, setKnown] = createSignal<ReadonlyMap<string, Marker>>(new Map());
  let done = false;
  onCleanup(() => {
    done = true;
  });
  const asked = new Set<string>();
  const ask = async (sessionID: string) => {
    const { flow } = await context.client.rpc(api).state({ sessionID });
    if (!flow || done) return;
    const { steps } = parse(flow.source);
    const finished = steps.filter(({ n }) => settled(flow, n)).length;
    if (finished === steps.length) return;
    const marker = { done: finished, total: steps.length };
    setKnown((map) => new Map(map).set(sessionID, marker));
  };
  createEffect(() => {
    for (const sessionID of roots()) {
      if (asked.has(sessionID)) continue;
      asked.add(sessionID);
      void ask(sessionID).catch(() => undefined);
    }
  });
  return (sessionID: string) => known().get(sessionID);
}
