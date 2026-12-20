import { pinned } from "../retitle/rpc.ts";
import { eligible, recover } from "../sessions/roles.ts";
import { split, tag } from "../sessions/tags.ts";
import type { Target } from "./targets.ts";

export const guidance = [
  "Stay unbound by default. Attach without asking only when this session itself owns one lasting ticket, PR or deliverable.",
  "References, reads and delegation do not count. PMs and cross-ticket sessions use only an aggregate view the user explicitly chose.",
  "Respect manual detaches. Reuse a name for the same destination; otherwise name the destination in at most 34 display cells rather than copying the session title.",
].join(" ");

export function exempt(session: Parameters<typeof eligible>[0]) {
  if (!eligible(session) || tag(session.title)?.flags.includes("refusals")) return true;
  const { plain } = split(session.title ?? "");
  const assignment = recover(session);
  return (
    assignment?.role === "coordinator" ||
    (!assignment && pinned(plain) && plain.endsWith(" PM")) ||
    plain.toUpperCase() === "LEADPIER ISSUES"
  );
}

export function phrase(target: Target) {
  return [
    `Artifact check: apply this only to \`${target.label}\`.`,
    guidance,
    "If it qualifies, use `artifact` directly. Otherwise skip silently.",
    "Do not reply to, acknowledge, or mention this note to the user.",
  ].join(" ");
}
