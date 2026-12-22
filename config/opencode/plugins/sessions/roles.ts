import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Option, Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { RootID } from "../drive/rpc.ts";
import type { Ref } from "../lanes/pick.ts";
import { MAX_CHARS, MAX_WORDS, titleCase, tokens } from "../retitle/case.ts";
import { pinned } from "../retitle/rpc.ts";
import { picks, pool } from "./picks.ts";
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
    behavior: "Decide, hand the work off and compact often.",
  },
  coordinator: {
    label: "PM",
    icon: "\u{f066c}",
    lifetime: "feature set",
    behavior: "Order, verify and land the work, without writing code.",
  },
  task: {
    label: "Contributor",
    icon: "\u{f0431}",
    lifetime: "task",
    behavior: "Report the result, then finish.",
  },
  ongoing: {
    label: "Maintainer",
    icon: "\u{f06e4}",
    lifetime: "until retired",
    behavior: "Keep one goal going inside its boundary.",
  },
} as const;

export type Role = keyof typeof roles;
export const kind = (assignment: Assignment) => (assignment.role === "contributor" ? assignment.term : assignment.role);

export function standsBy(assignment?: Assignment) {
  const role = assignment && kind(assignment);
  return role === "owner" || role === "coordinator" || role === "ongoing";
}

export const maintainer = (assignment?: Assignment) => !!assignment && kind(assignment) === "ongoing";

export const pins = (title: string | undefined, assignment?: Assignment) => pinned(title) || maintainer(assignment);

function mixed(plain: string) {
  const name = titleCase(plain);
  return pinned(name) ? titleCase(plain.toLowerCase()) : name;
}

export function casing(plain: string, assignment?: Assignment) {
  if (maintainer(assignment)) return mixed(plain);
  return pinned(plain) ? tokens(plain).join(" ") : titleCase(plain);
}

export type RoleDefault = (typeof picks)[number];

const picksByName = new Map<string, RoleDefault>(picks.map((pick) => [pick.label.toLowerCase(), pick]));
export const claude: ReadonlySet<string> = new Set(Object.values(claudeAccounts).map((account) => account.id));
const decodeOverrides = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

function overridesFile() {
  return path.join(
    process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
    "opencode",
    "role-defaults.json",
  );
}

export function defaultModel(role: Role): RoleDefault {
  let raw: string;
  try {
    raw = readFileSync(overridesFile(), "utf8");
  } catch {
    return picks[0];
  }
  const overrides = Option.getOrUndefined(decodeOverrides(raw));
  const choice = overrides && Object.hasOwn(overrides, role) ? overrides[role] : undefined;
  return (typeof choice === "string" ? picksByName.get(choice) : undefined) ?? picks[0];
}

export function provider(id: string) {
  return Object.values(claudeAccounts).some((account) => account.main && account.id === id) ? pool : id;
}

export function onDefault(target: Role | RoleDefault, model?: Ref) {
  const { providerID, modelID, variant } = typeof target === "string" ? defaultModel(target) : target;
  if (!model || model.id !== modelID || model.variant !== variant) return false;
  return providerID === pool
    ? model.providerID === pool || claude.has(model.providerID)
    : model.providerID === providerID;
}

type Session = {
  readonly id: string;
  readonly parentID?: string | null;
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
};

export type LiveSession = Session & { time: { archived?: unknown } };

export const eligible = (session: LiveSession) =>
  !session.parentID &&
  session.time.archived === undefined &&
  session.metadata?.closed === undefined &&
  !tag(session.title)?.state;

const decode = Schema.decodeUnknownOption(Assignment, { onExcessProperty: "error" });

export function recover(session: Session) {
  const saved = session.metadata?.sessionRole;
  if (session.parentID || !saved) return undefined;
  const assignment = Option.getOrUndefined(decode(saved));
  return assignment?.root === session.id ? assignment : undefined;
}

export function active(session: LiveSession) {
  return eligible(session) && !session.id.startsWith("ses_aut_") ? recover(session) : undefined;
}

export function leads(session: LiveSession) {
  const role = active(session)?.role;
  return role === "owner" || role === "coordinator";
}

export const sameRole = Schema.toEquivalence(Schema.NullOr(Assignment));

export function unchanged(
  session: Session,
  expected: { sessionID: string; title?: string; current: Assignment | null },
) {
  return (
    session.id === expected.sessionID &&
    session.title === expected.title &&
    sameRole(expected.current, recover(session) ?? null)
  );
}

export function icon(session: Session) {
  const assignment = recover(session);
  return assignment && roles[kind(assignment)].icon;
}

export function note(assignment: Assignment) {
  const { label, lifetime, behavior } = roles[kind(assignment)];
  return `User-assigned session role: ${label} (${lifetime}). ${behavior} ${scopeNote(assignment)}`;
}

export function scopeNote(assignment: Assignment) {
  if (assignment.role === "coordinator" && /^session(?: pm)*$/iu.test(assignment.scope))
    return "Scope: Session. You can manage release priority and grant turns when you are the only active Session PM. A turn does not authorize Publish or deployment.";
  return `No additional permissions. Scope (label only): ${JSON.stringify(assignment.scope)}.`;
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

export function naming(assignment: Assignment, title: string) {
  const { prefix, plain } = split(title);
  const role = kind(assignment);
  const scope = normalize(role, assignment.scope);
  if (role === "coordinator" && !scope) return { issue: "Enter a name before PM." };
  if (!valid(scope)) return { issue: "Use a short name with letters and no tags." };
  let name = scope.toUpperCase();
  if (!pinned(name)) return { issue: "Use a name with uppercase and lowercase forms." };
  if (role === "owner") {
    name = name.replace(/[ -]/gu, "");
    if (!/^[\p{Lu}\p{N}]+$/u.test(name)) return { issue: "Use one word or a joined compound." };
  } else if (role === "coordinator") {
    name += " PM";
  } else {
    name = mixed(scope);
    if (role === "ongoing" && plain.toLowerCase() === name.toLowerCase() && mixed(plain) === plain) name = plain;
    if (pinned(name)) return { issue: "Use a longer name so the title isn’t all caps." };
  }
  if (name.split(" ").length > MAX_WORDS || name.length > MAX_CHARS)
    return { issue: `Use at most ${MAX_WORDS} words and ${MAX_CHARS} characters, including any PM suffix.` };
  return { proposed: prefix + name, matches: plain === name };
}

export function appointment(current: Assignment | null, next: Assignment | null) {
  return next !== null && standsBy(next) && (!current || kind(current) !== kind(next));
}
