import { Schema } from "effect";
import { STANDBY, type Ladder, type Level } from "./limits.ts";
import { standing } from "./live.ts";

export type HookMessage = {
  readonly id?: string;
  readonly role: string;
  readonly content: readonly unknown[];
};

const Kind = Schema.Literals(["note", "target", "urge"]);

export const Anchor = Schema.Struct({
  kind: Kind,
  anchorID: Schema.String,
  text: Schema.String,
});
export type Anchor = typeof Anchor.Type;

const Stored = Schema.Struct({
  epoch: Schema.String,
  notes: Schema.Array(Anchor),
});

const Legacy = Schema.Struct({
  epoch: Schema.String,
  level: Schema.optionalKey(Schema.Number),
  id: Schema.optionalKey(Schema.String),
});

export type RecordState = {
  readonly epoch: string;
  readonly highest?: Level["kind"];
  readonly notes: readonly Anchor[];
};

const ORDER: Record<Level["kind"], number> = { note: 1, target: 2, urge: 3 };

function maxKind(notes: readonly Anchor[]): Level["kind"] | undefined {
  let top: Level["kind"] | undefined;
  for (const item of notes) if (!top || ORDER[item.kind] > ORDER[top]) top = item.kind;
  return top;
}

function legacyKind(level?: number): Level["kind"] {
  if (level !== undefined && level >= 400_000) return "urge";
  if (level !== undefined && level >= 300_000) return "target";
  return "note";
}

export function decodeRecord(raw: unknown, epoch: string): RecordState {
  if (Schema.is(Stored)(raw) && raw.epoch === epoch) return { epoch, highest: maxKind(raw.notes), notes: raw.notes };
  if (Schema.is(Legacy)(raw) && raw.epoch === epoch && raw.id === undefined)
    return { epoch, highest: legacyKind(raw.level), notes: [] };
  return { epoch, notes: [] };
}

export function applyNotes<T extends HookMessage>(messages: readonly T[], notes: readonly Anchor[]): T[] {
  if (!notes.length) return [...messages];
  const next = [...messages];
  for (const item of notes) {
    const index = next.findIndex((message, at) => at > 0 && message.id === item.anchorID && message.role === "user");
    if (index <= 0) continue;
    const target = next[index];
    const parts = Array.isArray(target.content) ? target.content : [];
    next[index] = { ...target, content: [...parts, { type: "text", text: item.text }] };
  }
  return next;
}

export function label(tokens: number) {
  return tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(2)}M` : `${Math.round(tokens / 1_000)}K`;
}

export const SUMMARY = [
  "Summary rules for this session:",
  "- Quote the latest real user message verbatim, and mark each of its questions or requests as answered or open.",
  '- Record whether each plan or workflow is approved, proposed, or pending, and quote the user words that approved it. A harness "Continue if you have next steps" message is not approval.',
  '- Keep user decisions in their own words and at their own firmness; keep hedges such as "maybe" or "idk" as hedges.',
  "- Keep standing user instructions verbatim, especially instructions about what to do after compaction.",
  "- List uncommitted work by path, and mark each path as this session's work to commit, another session's work, or work to leave alone.",
  "- Drop items carried from the previous summary that are finished, superseded, or no longer relevant.",
].join("\n");

export const CHILD =
  "- This is a delegate child session. Keep its brief's objective, write scope, exclusions, rules, and acceptance checks, as updated by later prompts.";

export const WAKE =
  "Compaction finished while the session was idle; follow the recovery line in the checkpoint summary.";

export const description = `Queue compaction after this turn. A follow-up resumes the session unless an assigned Owner, PM or Maintainer with Drive on uses \`standby: true\` between assignments (${label(STANDBY)} minimum, no follow-up). Pass \`requested: true\` only when the user explicitly asked to compact; otherwise wait for the applicable threshold (this model's context note unless entering standby) and a clear finished-work point: a commit landed or the task is done, no running children, edits, or repairs are in flight, and no question is open, including an unanswered user question. Ask via \`questions\` only if that point is unclear and the tool is available. When a turn finishes the session's original ask and is closing via \`done\`, \`done\` replaces compaction. Before calling it, a root session entering standby or owing anything past this turn updates its standing file, \`${standing("<session ID>")}\`.`;

const SILENT = "Do not reply to, acknowledge, or mention this note to the user.";

const CLOSING =
  "If this turn finishes the session's original ask and is closing via `done`, `done` replaces compaction; ignore this note when closing.";

const POINT =
  "an eligible finished-work point (a commit landed or the task is done, no children, edits, or repairs are in flight, and no question is open, including an unanswered user question)";

const BREAK =
  "a clean step boundary (no children in flight, no repair pending, and no open question, including an unanswered user question)";

const NATIVE = "Native auto-compaction runs mid-turn if context keeps growing.";

const DRIFT = "If focus drifts, check the original ask and evidence directly rather than forcing a full reset.";

function resume(target: number) {
  return `ending an active workflow at ${BREAK} auto-compacts when the turn finishes at or above ${label(target)}, and \`recommended\` resumes unfinished steps`;
}

function declined(urge: number) {
  return `If the user declined compaction since the last one, do not raise it again before the ${label(urge)} note.`;
}

function standingNote(sessionID: string) {
  return `If this session owes anything past this turn, update its standing file, \`${standing(sessionID)}\`, before compacting.`;
}

export function nudge(sessionID: string, level: Level, bounds: Ladder, running = false) {
  const head = `Context note: ${label(level.tokens)} tokens. ${SILENT}`;
  const tail = standingNote(sessionID);
  const keep = declined(bounds.urge);
  const after = resume(bounds.target);
  if (level.kind === "note") {
    const body = running
      ? `Informational only: no action needed while work is active; ${after} if a natural break comes up. ${DRIFT} ${keep}`
      : `Informational only: no action needed while work is active; compacting without asking at ${POINT} is fine if one comes up, rather than mid-task or while delivering findings, a proposal, or open choices. ${DRIFT} ${keep}`;
    return `${head} ${body} ${CLOSING} ${tail}`;
  }
  if (level.kind === "target") {
    const body = running
      ? `Model target reached (${label(bounds.target)}): a good point to compact once current work naturally reaches a clean boundary; ${after}. ${keep}`
      : `Model target reached (${label(bounds.target)}): a good point to compact without asking once current work naturally reaches ${POINT}; ask via \`questions\` only if that point is unclear and the tool is available. ${keep}`;
    return `${head} ${body} ${CLOSING} ${tail}`;
  }
  const native = bounds.nativeClose ? ` ${NATIVE}` : "";
  const body = running
    ? `High context (${label(bounds.urge)}): prefer compacting at the next eligible boundary before starting new work, letting any in-flight deploy, migration, push, or coupled wave finish first; ${after}. If the user declined compaction, hold and ask once more via \`questions\` when available.${native}`
    : `High context (${label(bounds.urge)}): prefer compacting without asking at the next ${POINT} before starting new work, letting any in-flight deploy, migration, push, or coupled wave finish first. If the user declined compaction, hold and ask once more via \`questions\` when available.${native}`;
  return `${head} ${body} ${CLOSING} ${tail}`;
}
