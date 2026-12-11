import { Schema } from "effect";
import { tag } from "../sessions/tags.ts";
import { absorb, covers, extract, turn, webby, type Target, type Turn } from "./targets.ts";

export type HookMessage = {
  readonly id?: string;
  readonly role: string;
  readonly content: readonly unknown[];
};

const Kind = Schema.Literals(["initial", "regroup", "emerged", "shift"]);
export type Kind = typeof Kind.Type;

export const Anchor = Schema.Struct({ kind: Kind, anchorID: Schema.String, text: Schema.String });
export type Anchor = typeof Anchor.Type;

export const State = Schema.Struct({
  epoch: Schema.String,
  notes: Schema.Array(Anchor),
  initialSent: Schema.Boolean,
  lastNudgeAt: Schema.Number,
  seenTargets: Schema.Array(Schema.String),
  pendingRegroup: Schema.Boolean,
  manualDetached: Schema.Array(Schema.String),
  wrote: Schema.Boolean,
});
export type State = typeof State.Type;

const stored = Schema.is(State);

export function decode(raw: unknown, epoch: string): State {
  const empty: State = {
    epoch,
    notes: [],
    initialSent: false,
    lastNudgeAt: 0,
    seenTargets: [],
    pendingRegroup: false,
    manualDetached: [],
    wrote: false,
  };
  if (!stored(raw)) return empty;
  if (raw.epoch === epoch) return raw;
  return { ...empty, pendingRegroup: raw.pendingRegroup, manualDetached: raw.manualDetached };
}

export function applyNotes<T extends HookMessage>(
  messages: readonly T[],
  notes: readonly Anchor[],
  epoch: string,
): T[] {
  const next = [...messages];
  for (const item of notes) {
    const first = epoch === "" && item.kind === "initial";
    const index = next.findIndex(
      (message, at) => (at > 0 || first) && message.id === item.anchorID && message.role === "user",
    );
    if (index < 0) continue;
    const target = next[index];
    const parts = Array.isArray(target.content) ? target.content : [];
    next[index] = { ...target, content: [...parts, { type: "text", text: item.text }] };
  }
  return next;
}

export type Arm = { readonly kind: Kind; readonly targets: readonly Target[] };
export type Bound = { readonly name: string; readonly links: readonly Target[] };

const CAP = 2;
export const COOLDOWN = { emerged: 2 * 60_000, shift: 3 * 60_000 };

const sent = (state: State, kind: Kind) => state.notes.filter((item) => item.kind === kind).length;

const dropped = (state: State, target: Target) =>
  state.manualDetached.some(
    (key) => key === target.key || (target.kind === "file" && target.key.startsWith(`${key}/`)),
  );

function unseen(state: State, into: Turn) {
  if (into.sweep) return [];
  return [...into.targets.values()].filter(
    (target) =>
      (target.kind === "ticket" || target.kind === "site") &&
      !state.seenTargets.includes(target.key) &&
      !dropped(state, target),
  );
}

function shift(state: State, into: Turn, bound: Bound, now: number): Arm | undefined {
  if (sent(state, "shift") >= CAP || now - state.lastNudgeAt < COOLDOWN.shift) return;
  const moved = unseen(state, into).filter((target) => !bound.links.some((link) => covers(link, target)));
  return moved.length ? { kind: "shift", targets: moved } : undefined;
}

function unattached(state: State, into: Turn, now: number): Arm | undefined {
  const found = [...into.targets.values()].filter((target) => !dropped(state, target));
  const detached = state.manualDetached.length > 0;
  if (!state.initialSent) {
    if (into.sweep) return;
    const work = detached ? found.some(webby) : found.length > 0 || into.files || into.launched;
    return work ? { kind: "initial", targets: found } : undefined;
  }
  if (sent(state, "emerged") >= CAP) return;
  const brand = unseen(state, into);
  if (brand.length) return { kind: "emerged", targets: brand };
  const first = into.wrote && !state.wrote && !detached && !into.nudged;
  if (first && now - state.lastNudgeAt >= COOLDOWN.emerged)
    return { kind: "emerged", targets: found.filter((target) => !webby(target)) };
}

export function settle(state: State, into: Turn, bound: Bound | undefined, now: number): { state: State; arm?: Arm } {
  const next = into.wrote && !state.wrote ? { ...state, wrote: true } : state;
  if (into.touched) return { state: next.pendingRegroup ? { ...next, pendingRegroup: false } : next };
  if (next.pendingRegroup) return { state: next, arm: into.compacting ? undefined : { kind: "regroup", targets: [] } };
  return { state: next, arm: bound ? shift(state, into, bound, now) : unattached(state, into, now) };
}

export function opening(state: State, said: string, base: string): Arm | undefined {
  if (state.epoch !== "" || state.initialSent) return;
  const into = turn();
  absorb(into, extract(said, base, true));
  return into.sweep || !into.targets.size ? undefined : { kind: "initial", targets: [...into.targets.values()] };
}

const SEEN = 50;

function remember(kept: readonly string[], keys: readonly string[]) {
  return [...kept.filter((key) => !keys.includes(key)), ...keys].slice(-SEEN);
}

function mark(state: State, targets: readonly Target[], now: number, initial = false): State {
  return {
    ...state,
    initialSent: state.initialSent || initial,
    lastNudgeAt: now,
    seenTargets: remember(
      state.seenTargets,
      targets.map((target) => target.key),
    ),
  };
}

export function deliver(state: State, arm: Arm, anchor: Anchor, now: number): State {
  const next = mark(state, arm.targets, now, arm.kind === "initial");
  return {
    ...next,
    notes: [...state.notes, anchor],
    pendingRegroup: arm.kind === "regroup" ? false : state.pendingRegroup,
  };
}

export function flowed(state: State, start: boolean, attached: boolean, now: number): State {
  const next = mark(state, [], now, start && !attached);
  return start ? { ...next, pendingRegroup: false } : next;
}

export function touch(state: State, links: readonly Target[], detached: boolean): State {
  const keys = links.map((link) => link.key);
  if (detached) return { ...state, pendingRegroup: false, manualDetached: remember(state.manualDetached, keys) };
  return {
    ...state,
    pendingRegroup: false,
    seenTargets: remember(state.seenTargets, keys),
    manualDetached: state.manualDetached.filter((key) => !keys.includes(key)),
  };
}

type Session = { readonly parentID?: string; readonly title?: string; readonly time: { readonly archived?: unknown } };

export function exempt(session: Session) {
  const found = tag(session.title);
  return (
    session.parentID !== undefined ||
    session.time.archived !== undefined ||
    found?.state !== undefined ||
    found?.flags.includes("refusals") === true
  );
}

const SILENT = "Do not reply to, acknowledge, or mention this note to the user.";

function labels(targets: readonly Target[]) {
  const shown = targets.slice(0, 3).map((target) => `\`${target.label}\``);
  return shown.length ? ` (${shown.join(", ")})` : "";
}

function lead(kind: Note, current: string | undefined, targets: readonly Target[]) {
  const named = current === undefined ? "" : `this session is attached to "${current}"`;
  switch (kind) {
    case "initial":
      return `Artifact check: this session started concrete work${labels(targets)}.`;
    case "emerged":
      return `Artifact check: a concrete target emerged${labels(targets)}.`;
    case "shift":
      return `Artifact check: ${named}, but work moved to new targets${labels(targets)}.`;
    case "regroup":
      return named
        ? `Artifact check (after regroup): ${named}; update it if the regrouped focus moved.`
        : "Artifact check (after regroup): if the regrouped work tends a durable target, attach it.";
    case "start":
      return named
        ? `Artifact check (workflow started): ${named}; update it if this workflow tends something else.`
        : "Artifact check (workflow started): if this workflow tends a durable target, attach it now.";
    case "end":
      return "Artifact check (workflow ended): this session is still unattached; if the work produced a durable target, attach it.";
  }
}

export type Note = Kind | "start" | "end";

export type View = {
  readonly kind: Note;
  readonly current?: string;
  readonly targets: readonly Target[];
  readonly matches: readonly string[];
};

export function phrase({ kind, current, targets, matches }: View) {
  const others = matches.filter((name) => name !== current);
  const ticket = targets.find((target) => target.key.startsWith("leadpier#"));
  const reuse = others.length
    ? `Matching artifacts: ${others.map((name) => `"${name}"`).join(", ")}; reuse one by name.`
    : "Reuse an existing artifact name when one matches.";
  const canon = ticket ? ` Name a LeadPier ticket "LeadPier #${ticket.key.slice("leadpier#".length)}".` : "";
  return [
    lead(kind, current, targets),
    `${reuse}${canon}`,
    "Attach or update directly with `artifact`—never ask the user via `question`—or skip silently if nothing durable exists yet or the session is meta or Q&A.",
    SILENT,
  ].join(" ");
}
