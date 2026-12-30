import type { Wake } from "./park.ts";
import type { Menu } from "./rpc.ts";

export type Terms = {
  wake: Extract<Wake, { kind: "manual" | "work" | "personal" | "backburner" | "qa" | "time" | "soak" }>;
  exact: boolean;
  why: string;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const scale: Record<string, number> = { m: MINUTE, h: HOUR, d: DAY, w: 7 * DAY };
const words = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const span = new RegExp(
  String.raw`^(?:in |for |after )?(?:(\d+(?:\.\d+)?) ?|(an?|${words.join("|")}) )(m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)(?: from now| later)?$`,
  "u",
);
const date = /^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{2}):(\d{2}))?$/u;

export const furthest = 366 * DAY;
export const ahead = (at: number, now = Date.now()) => at >= now + MINUTE && at <= now + furthest;

const picked: Partial<Record<Menu, string>> = {
  manual: "Manual",
  work: "Work",
  personal: "Personal",
  backburner: "Backburner",
  "qa-desk": "Desk QA",
  "qa-phone": "Phone QA",
  time: "a wake time",
  soak: "a soak",
};

export function terms(kind: Menu, detail: string | undefined, at: number, now = Date.now()): Terms | undefined {
  const label = picked[kind];
  if (!label) return;
  const why = `Picked ${label} in the Park menu`;
  switch (kind) {
    case "manual":
    case "work":
    case "personal":
    case "backburner":
      return { wake: { kind }, exact: true, why };
    case "qa-desk":
      return { wake: { kind: "qa", on: "desk" }, exact: true, why };
    case "qa-phone":
      return { wake: { kind: "qa", on: "phone" }, exact: true, why };
    case "time":
    case "soak": {
      const found = detail === undefined ? undefined : when(detail, at);
      if (!found || !ahead(found.at, now)) return;
      return { wake: { kind, at: found.at }, exact: found.exact, why };
    }
    default:
      return;
  }
}

export function when(text: string, base: number) {
  const said = text.trim().toLowerCase();
  if (said === "tomorrow" || said === "tonight") {
    const start = new Date(base);
    const day = start.getDate() + (said === "tomorrow" ? 1 : 0);
    const at = new Date(start.getFullYear(), start.getMonth(), day, said === "tomorrow" ? 9 : 20);
    return { at: at.getTime(), exact: false };
  }
  const length = span.exec(said);
  if (length) {
    const [, digits, word, unit] = length;
    const count = digits ? Number(digits) : word.startsWith("a") ? 1 : words.indexOf(word) + 1;
    return { at: Math.ceil(base + count * scale[unit[0]]), exact: true };
  }
  const found = date.exec(said);
  if (!found) return;
  const [, year, month, day, hour, minute] = found;
  const parts = [Number(year), Number(month) - 1, Number(day), Number(hour ?? 9), Number(minute ?? 0)];
  const at = new Date(parts[0], parts[1], parts[2], parts[3], parts[4]);
  const real = [at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes()];
  return real.every((value, index) => value === parts[index]) ? { at: at.getTime(), exact: !!hour } : undefined;
}

export const stamp = (at: number) => new Date(at).toLocaleString("sv-SE").slice(0, 16);
