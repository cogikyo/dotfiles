import { usageProvider } from "../usage/providers.ts";
import type { links } from "./links.ts";
import { label, waitLabel, when, type Park } from "./park.ts";
import { title } from "./tags.ts";

export type Detail = {
  why?: string;
  prefix?: string;
  wake: string;
  next?: string;
  search: string;
  short?: string;
  focus?: string;
  recheck?: number;
  deadline?: string;
};

const plain = (text: string) =>
  Bun.stripANSI(text)
    .replace(/\b(?:ses|msg|aut|frm|form|job|call|prt)_[\w-]+/gu, "…")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();

function duration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (!seconds) return "<1s";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`, seconds % 60 && `${seconds % 60}s`]
    .filter(Boolean)
    .join(" ");
}

function trigger({ wake, at }: Park, peer: string) {
  switch (wake.kind) {
    case "blocked": {
      const condition = wake.condition && plain(wake.condition);
      return {
        prefix: wake.request ? `${peer} confirms` : `Verify with ${peer}`,
        wake: condition || "Completion",
        short: condition ? `${peer}: ${condition}` : peer,
        focus: peer,
      };
    }
    case "dependency": {
      const condition = plain(wake.on);
      return {
        prefix: wake.human ? "You confirm" : wake.automation ? "Check confirms" : "Confirmation",
        wake: condition,
        short: wake.human ? `Confirm: ${condition}` : condition,
        focus: condition,
      };
    }
    case "review": {
      const reviewer = plain(wake.on);
      return { prefix: "External review", wake: reviewer, focus: reviewer };
    }
    case "wait":
      return { wake: label(wake), recheck: wake.at };
    case "time":
    case "soak": {
      const deadline = when(wake.at);
      const span = wake.at > at ? `${duration(wake.at - at)} ` : "";
      return {
        prefix: wake.kind === "soak" ? "Soak" : "Wake",
        wake: `${span}until ${deadline}`,
        short: `${span}to ${deadline}`,
        deadline,
      };
    }
    case "qa":
      return { wake: wake.on === "desk" ? "Desk QA" : "Phone QA" };
    case "usage":
      return { wake: `${usageProvider(wake.provider)?.label ?? "Provider"} capacity` };
    case "check":
      return { wake: "PM verifies the check", short: "PM check" };
    case "manual":
      return { wake: "Your go-ahead" };
    case "work":
      return { wake: "Back on paid work" };
    case "personal":
      return { wake: "Back on personal time" };
    case "backburner":
      return { wake: "Related work starts" };
  }
}

export const prose = ({ wake }: Park, text: string) =>
  plain(wake.kind === "check" && wake.command ? text.replaceAll(wake.command, "the check") : text);

export function detail(id: string, park: Park, linked?: ReturnType<ReturnType<typeof links>>): Detail {
  const { wake } = park;
  const peer = wake.kind === "blocked" && linked?.on.get(id) === wake.on && linked.roots.get(wake.on);
  if (wake.kind === "blocked" && !peer) return { wake: "Blocked · peer unavailable", search: "blocked" };
  const name = peer ? plain(title(peer)) : "";
  const info = trigger(park, name);
  const why = prose(park, park.why);
  return {
    ...info,
    why,
    next: prose(park, park.next),
    search: plain(`${label(wake, name)} ${why} ${info.wake}`),
  };
}

function clip(text: string, width: number) {
  const shown = Bun.sliceAnsi(text, 0, width, "…");
  return Bun.stringWidth(shown) > width ? Bun.sliceAnsi(text, 0, width - 1, "…") : shown;
}

export function summary({ why, wake, short, focus, recheck, deadline }: Detail, width: number, gap = " · ") {
  if (why === undefined) return clip(wake.replace(" · ", gap), width);
  if (recheck !== undefined) {
    const text = waitLabel(why, recheck, width * 2);
    const at = text.lastIndexOf(" · ");
    return text.slice(0, at) + gap + text.slice(at + 3);
  }
  const room = width - gap.length;
  const minimum = Math.min(12, Bun.stringWidth(why));
  let target = short ?? wake;
  if (focus && room < 36 && Bun.stringWidth(why) + Bun.stringWidth(target) > room) {
    const left = room - Bun.stringWidth(focus);
    return left >= minimum ? `${clip(why, left)}${gap}${focus}` : clip(focus, width);
  }
  if (deadline && Bun.stringWidth(target) > room - minimum) target = deadline;
  const left = Math.max(deadline ? 0 : Math.floor(room / 2), room - Bun.stringWidth(target));
  if (left < 1) return target;
  const reason = clip(why, left);
  return `${reason}${gap}${clip(target, room - Bun.stringWidth(reason))}`;
}
