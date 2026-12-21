import { isOverclocked } from "./overclock.ts";
import { WEEK_MS } from "./types.ts";

export type Pace = { overclock: boolean; behind: number };

export async function pace(
  id: string,
  weekly: { usedPercent?: number; reset?: number } | undefined,
  now: number,
): Promise<Pace | undefined> {
  if (!weekly?.reset || weekly.reset <= now || !Number.isFinite(weekly.reset) || weekly.usedPercent === undefined)
    return;
  const elapsed = 100 * Math.max(0, 1 - (weekly.reset - now) / WEEK_MS);
  return {
    overclock: await isOverclocked(id, now),
    behind: elapsed - weekly.usedPercent,
  };
}

export function byPace(a: { pace?: Pace }, b: { pace?: Pace }) {
  if (!a.pace || !b.pace) return Number(!!b.pace) - Number(!!a.pace);
  return Number(b.pace.overclock) - Number(a.pace.overclock) || b.pace.behind - a.pace.behind;
}
