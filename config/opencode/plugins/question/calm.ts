import type { Question } from "./ledger.ts";
import { claim, idleSince, type Ledger } from "./store.ts";

const calm = 15_000;

export function deadlines(
  file: string,
  book: Ledger,
  emit: (question: Question) => Promise<void>,
  fail: (what: string, error: unknown) => void,
) {
  const timers = new Map<string, { since: number; timer: ReturnType<typeof setTimeout> }>();
  let stopped = false;

  const elapsed = async (asker: string, since: number) => {
    const open = (await book.all()).filter((question) => question.asker === asker && question.state === "open");
    if (stopped || !open.length || read(open).get(asker) !== "blocking") return;
    if (claim(`blocking/${asker}/${since}`)) await Promise.all(open.map(emit));
  };

  const read = (questions: readonly Question[]) => {
    const askers = new Set(questions.filter((item) => item.state === "open").map((item) => item.asker));
    const idle = idleSince(file, askers);
    const states = new Map<string, "idle" | "blocking">();
    const now = Date.now();
    for (const asker of askers) {
      const since = idle.get(asker);
      const current = timers.get(asker);
      if (current && current.since !== since) {
        clearTimeout(current.timer);
        timers.delete(asker);
      }
      if (since === undefined) continue;
      const delay = since + calm - now;
      states.set(asker, delay > 0 ? "idle" : "blocking");
      if (stopped || delay <= 0 || current?.since === since) continue;
      const timer = setTimeout(() => {
        timers.delete(asker);
        void elapsed(asker, since).catch((error: unknown) => fail("blocking", error));
      }, delay);
      timer.unref();
      timers.set(asker, { since, timer });
    }
    return states;
  };

  return {
    read,
    stop: () => {
      stopped = true;
      for (const { timer } of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
