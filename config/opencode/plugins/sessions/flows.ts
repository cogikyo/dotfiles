import { createEffect, createSignal, onCleanup } from "solid-js";
import { parse } from "../workflow/parse.ts";
import { api } from "../workflow/rpc.ts";
import { ready, settled } from "../workflow/state.ts";
import type { Context } from "./source.ts";

type Marker = { readonly done: number; readonly total: number; readonly you: number };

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
    const open = new Set(ready(flow, steps));
    const you =
      flow.status === "active" ? steps.filter((step) => step.owner.kind === "you" && open.has(step.n)).length : 0;
    const marker = { done: finished, total: steps.length, you };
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
