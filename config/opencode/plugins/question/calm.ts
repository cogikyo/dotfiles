import type { Row } from "./rpc.ts";

export const CALM_MS = 15_500;
const MIN_DELAY_MS = 500;

export type SessionTime = { readonly time?: { readonly idle?: number; readonly busy?: number } };

function rowDelay(sessionOf: (id: string) => SessionTime | undefined, row: Row, now: number) {
  const time = sessionOf(row.asker)?.time;
  const idle = time?.idle;
  const busy = time?.busy;
  if (idle === undefined || (busy !== undefined && busy > idle)) return CALM_MS;
  const remaining = idle + CALM_MS - now;
  return remaining > 0 ? Math.max(MIN_DELAY_MS, remaining) : CALM_MS;
}

export function nextBlockingDelay(
  sessionOf: (id: string) => SessionTime | undefined,
  rows: readonly Row[],
  now = Date.now(),
) {
  let soonest: number | undefined;
  for (const row of rows) {
    if (row.state !== "open" || !row.wait || row.blocking) continue;
    const delay = rowDelay(sessionOf, row, now);
    soonest = soonest === undefined ? delay : Math.min(soonest, delay);
  }
  return soonest;
}

export function createCalmTimer(onDue: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt: number | undefined;
  let stopped = false;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    dueAt = undefined;
  };

  const arm = (delay: number | undefined, preserveEarlier = false) => {
    if (stopped) return;
    if (delay === undefined) return clear();
    const nextDue = Date.now() + delay;
    if (preserveEarlier && dueAt !== undefined && dueAt <= nextDue) return;
    clear();
    dueAt = nextDue;
    timer = setTimeout(() => {
      timer = undefined;
      dueAt = undefined;
      if (!stopped) onDue();
    }, delay);
  };

  return {
    arm,
    stop() {
      stopped = true;
      clear();
    },
  };
}
