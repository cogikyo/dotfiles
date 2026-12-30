import type { Service } from "../question/service.ts";
import { call, resume, watch, withdraw, type View } from "./runner.ts";
import { kept, runs, saved } from "./state.ts";

const young = 60_000;
const pause = 2_000;

declare global {
  var runWatches: Map<string, AbortSignal> | undefined;
  var runReceipts: Set<string> | undefined;
}

// Every loaded location has its own copy of the plugin. One copy watches a run at a time.
globalThis.runWatches ??= new Map();
const watches = globalThis.runWatches;
const receipts = (globalThis.runReceipts ??= new Set<string>());

const over = ({ phase }: View) => phase === "ended" || phase === "lost";

export function watcher(core: Service, fail: (what: string, error: unknown) => void) {
  const stop = new AbortController();

  /** Copies a run into the ledger. Its result is acknowledged only once it's out of this process's hands. */
  const record = async (id: string, view: View) => {
    // A restarted runner says `lost` because of a file agents can write to, so that alone is no answer from him.
    if (view.by && view.phase !== "offered" && view.phase !== "lost")
      await core.starting(id, view.by === "phone" ? "phone" : "tui");
    if (!over(view) || !view.result || view.told) return;
    if (!receipts.has(id)) {
      await core.ended(id, view.result);
      receipts.add(id);
    }
    const reply = await call(id, "told");
    if (!reply.ok) throw new Error(reply.error ?? "The runner couldn't save the result receipt");
    receipts.delete(id);
  };

  const follow = async (id: string) => {
    let started = false;
    while (!stop.signal.aborted && kept(id)) {
      try {
        for await (const view of watch(id, stop.signal)) {
          await record(id, view);
          if (view.told) return;
          if (view.phase !== "offered" && !started) {
            started = true;
            void sweep();
          }
        }
      } catch (error) {
        if (stop.signal.aborted) return;
        if (!(error instanceof Error && "code" in error)) throw error;
      }
      if (stop.signal.aborted || !kept(id)) break;
      await resume(id);
      if (saved(id)?.queued) return;
      await Bun.sleep(pause);
    }
    if (stop.signal.aborted) return;
    await core.vanished(id);
    void sweep();
  };

  const adopt = (id: string) => {
    if (stop.signal.aborted || watches.has(id)) return;
    watches.set(id, stop.signal);
    void follow(id)
      .catch((error: unknown) => fail(`run ${id}`, error))
      .finally(() => {
        if (watches.get(id) === stop.signal) watches.delete(id);
      });
  };

  const sweep = async () => {
    const cards = await core.runs();
    for (const id of receipts) if (!kept(id) || saved(id)?.told) receipts.delete(id);
    for (const [id, state] of cards) if (state === "open") adopt(id);
    for (const { id, at } of runs()) {
      const found = saved(id);
      if (!found || found.told) continue;
      const card = cards.get(id);
      if (found.phase !== "offered") adopt(id);
      else if (card ? card !== "open" : Date.now() - at > young) await withdraw(id);
    }
  };

  return {
    adopt,
    sweep: () => sweep().catch((error: unknown) => fail("runs", error)),
    stop: () => {
      stop.abort();
      for (const [id, owner] of watches) if (owner === stop.signal) watches.delete(id);
    },
  };
}
