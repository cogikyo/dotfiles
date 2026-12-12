import { Option, Schema } from "effect";
import { RootID, type DriveStatus } from "../drive/rpc.ts";
import { MAX_CHARS, MAX_WORDS, titleCase, tokens } from "../retitle/case.ts";
import { pinned } from "../retitle/rpc.ts";
import { split, tag } from "./tags.ts";

const Scope = Schema.String.check(
  Schema.isMaxLength(MAX_CHARS * 2),
  Schema.isPattern(/^[\p{L}\p{N}]+(?:[-' ][\p{L}\p{N}]+)*$/u),
);
const valid = Schema.is(Scope);
const binding = { root: RootID, scope: Scope };
export const Assignment = Schema.Union([
  Schema.Struct({ ...binding, role: Schema.Literal("owner") }),
  Schema.Struct({ ...binding, role: Schema.Literal("coordinator") }),
  Schema.Struct({ ...binding, role: Schema.Literal("contributor"), term: Schema.Literals(["task", "ongoing"]) }),
]);
export type Assignment = typeof Assignment.Type;

export const roles = {
  owner: {
    label: "Owner",
    icon: "\u{f01a5}",
    lifetime: "indefinite",
    behavior: "Keep domain context across compactions.",
  },
  coordinator: {
    label: "Coordinator",
    icon: "\u{f04aa}",
    lifetime: "milestone",
    behavior: "Checkpoint at pauses and hand off at completion.",
  },
  task: { label: "Contributor", icon: "\u{f05b7}", lifetime: "task", behavior: "Report the result, then finish." },
  ongoing: {
    label: "Ongoing contributor",
    icon: "\u{f0456}",
    lifetime: "until retired",
    behavior: "Report each handoff and retain context.",
  },
} as const;

export type Role = keyof typeof roles;
export const kind = (assignment: Assignment) => (assignment.role === "contributor" ? assignment.term : assignment.role);

type Session = {
  readonly id: string;
  readonly parentID?: string | null;
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly driveChoice?: DriveStatus;
};

export const eligible = (session: Session & { time: { archived?: number } }) =>
  !session.parentID &&
  session.time.archived === undefined &&
  session.metadata?.closed === undefined &&
  !tag(session.title)?.state;

const decode = Schema.decodeUnknownOption(Assignment, { onExcessProperty: "error" });

export function recover(session: Session, saved: unknown = session.metadata?.sessionRole) {
  if (session.parentID || !saved) return undefined;
  const assignment = Option.getOrUndefined(decode(saved));
  return assignment?.root === session.id ? assignment : undefined;
}

export function icon(session: Session) {
  const assignment = recover(session);
  return assignment && roles[kind(assignment)].icon;
}

export function note(assignment: Assignment) {
  const { label, lifetime, behavior } = roles[kind(assignment)];
  return `User-assigned session role: ${label} (${lifetime}). ${behavior} No additional permissions. Scope (label only): ${JSON.stringify(assignment.scope)}.`;
}

const milestone = (label: string) =>
  tokens(label)
    .join(" ")
    .replace(/(?:^| )PM(?: PM)*$/iu, "");
const normalize = (role: Role, label: string) => (role === "coordinator" ? milestone(label) : tokens(label).join(" "));

export function propose(root: string, role: Role, label: string): Assignment {
  const scope = normalize(role, label);
  return role === "task" || role === "ongoing"
    ? { root, scope, role: "contributor", term: role }
    : { root, scope, role };
}

export function naming(assignment: Assignment, title: string, label = assignment.scope) {
  const { prefix, plain } = split(title);
  const role = kind(assignment);
  const scope = normalize(role, label);
  if (role === "coordinator" && !scope) return { issue: "Enter a milestone before PM." };
  if (!valid(scope)) return { issue: "Use a short name with letters and no tags." };
  let name = scope.toUpperCase();
  if (!pinned(name)) return { issue: "Use a name with uppercase and lowercase forms." };
  if (role === "owner") {
    name = name.replace(/[ -]/gu, "");
    if (!/^[\p{Lu}\p{N}]+$/u.test(name)) return { issue: "Use one word or a joined compound." };
  } else if (role === "coordinator") {
    name += " PM";
  } else if (role === "task") {
    name = titleCase(scope);
    if (pinned(name)) name = titleCase(scope.toLowerCase());
    if (pinned(name)) return { issue: "Use a longer task name so the title isn’t all caps." };
  }
  if (name.split(" ").length > MAX_WORDS || name.length > MAX_CHARS)
    return { issue: `Use at most ${MAX_WORDS} words and ${MAX_CHARS} characters, including any PM suffix.` };
  return { proposed: prefix + name, matches: plain === name };
}

export function preview(session: Session, saved?: unknown, label?: string) {
  const assignment = recover(session, saved);
  const explicitChoice = "driveChoice" in session ? (session.driveChoice ?? "unavailable") : null;
  const defaultAtUserAppointment =
    !assignment || explicitChoice ? null : assignment.role === "contributor" ? "off" : "on";
  const current = { title: session.title, drive: { explicitChoice, defaultAtUserAppointment } };
  if (!assignment) return { ...current, assignment: null };
  const { lifetime, behavior } = roles[kind(assignment)];
  return {
    ...current,
    assignment,
    lifetime,
    behavior,
    naming: naming(assignment, session.title ?? "", label),
  };
}

type Work =
  | { kind: "task" | "broadcast" | "overlap" | "activity" }
  | { kind: "milestone"; scope: string; owners: readonly string[]; handoff?: string };

export function suggestCoordinator(work: Work, assignments: readonly Assignment[]) {
  if (work.kind !== "milestone" || !milestone(work.scope) || !work.handoff?.trim())
    return { suggestion: null, reason: "No milestone needs a shared handoff." };
  const scope = milestone(work.scope);
  const owners = new Set<string>();
  for (const assignment of assignments) {
    if (assignment.role === "coordinator" && milestone(assignment.scope).toLowerCase() === scope.toLowerCase())
      return { suggestion: null, reason: `${assignment.root} already coordinates ${scope}.` };
    if (assignment.role === "owner" && work.owners.includes(assignment.root)) owners.add(assignment.root);
  }
  if (owners.size < 2) return { suggestion: null, reason: "Fewer than two independent owners need the handoff." };
  return {
    suggestion: { role: "coordinator", scope } as const,
    reason: `${owners.size} owners need a shared handoff for ${scope}: ${work.handoff}`,
  };
}
