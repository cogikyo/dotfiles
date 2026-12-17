import type { Database } from "bun:sqlite";
import { Option, Schema } from "effect";
import { attention } from "./attention.ts";
import { holds } from "./hold.ts";
import { parked } from "./park.ts";
import { reasons, type Reader } from "./query.ts";
import { eligible, recover } from "./roles.ts";
import { reader as stopped } from "./stops.ts";
import { tag } from "./tags.ts";

export type State =
  | "pending"
  | "queued"
  | "open"
  | "answered"
  | "held"
  | "withdrawn"
  | "withheld"
  | "other"
  | "ambiguous"
  | "unknown";

export type Episode = {
  ref: string;
  tool: "question" | "finished" | "done" | "publish" | "workflow" | "terminal" | "park" | "ledger";
  call?: string;
  seq: number;
  settled?: number;
  state: State;
  detail?: string;
  after: string[];
};

export type Member = { id: string; directory: string; workspace: string | null };

export type Scanned = {
  id: string;
  title: string | null;
  directory: string;
  updated: number;
  role: "task" | "none" | "invalid" | "unknown";
  activity: string[];
  park?: string;
  frozen: boolean;
  proposal: boolean;
  attention: boolean;
  stopped: boolean;
  notes: string[];
  gaps: string[];
  finish?: Episode;
  hold?: Episode;
  members: Member[];
};

type Root = {
  id: string;
  title: string | null;
  directory: string;
  metadata: string | null;
  updated: number;
  busy: number | null;
  outcome: string | null;
  revert: number;
};

type Call = { seq: number; message: string; position: number; item: string };

type Input = {
  id: string;
  seq: number;
  type: string;
  automation: number;
  source: string | null;
  state: string | null;
  call: unknown;
  message: unknown;
  ledger: unknown;
  by: unknown;
  answers: string | null;
  decisions: string | null;
  notice: number | null;
};

type Item = {
  id?: string;
  name?: string;
  state?: { status?: string; input?: unknown; metadata?: Readonly<Record<string, unknown>> };
  native?: { metadata?: Readonly<Record<string, unknown>> };
};

type Draft = Omit<Episode, "state" | "after"> & { state?: State; message?: string; at: number; note?: number };
type Settled = Pick<Draft, "state" | "detail">;

const tools = {
  question: "question",
  mcp_opencode_question: "question",
  done: "done",
  mcp_opencode_done: "done",
  publish: "publish",
  mcp_opencode_publish: "publish",
  workflow: "workflow",
  terminal: "terminal",
  mcp_opencode_terminal: "terminal",
} as const;

const known = (name?: string): name is keyof typeof tools => name !== undefined && Object.hasOwn(tools, name);

const named = Object.keys(tools)
  .map((name) => `'${name}'`)
  .join(", ");

const roster = `
  SELECT id, title, directory, metadata, time_updated AS updated, time_busy AS busy,
    idle_outcome AS outcome, revert IS NOT NULL AS revert
  FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY id`;

const family = (raw: string) => `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT child.id FROM session_v2 AS child JOIN tree ON child.parent_id = tree.id
  )
  SELECT s.id, s.directory, s.workspace_id AS workspace, ${reasons("s", raw)} AS reasons
  FROM tree JOIN session_v2 AS s ON s.id = tree.id`;

const calls = `
  SELECT m.seq, m.id AS message, p.data AS item,
    (SELECT count(*) FROM session_part AS q WHERE q.message_id = m.id AND q.ordinal < p.ordinal) AS position
  FROM session_part AS p JOIN session_message AS m ON m.id = p.message_id
  WHERE p.session_id = ?1 AND p.type = 'tool' AND m.type = 'assistant'
    AND json_extract(p.data, '$.name') IN (${named})
  UNION ALL
  SELECT m.seq, m.id, c.value, (SELECT count(*) FROM session_part AS q WHERE q.message_id = m.id) + c.key
  FROM session_message AS m, json_each(m.data, '$.content') AS c
  WHERE m.session_id = ?1 AND m.type = 'assistant' AND json_type(m.data, '$.content') = 'array'
    AND json_extract(c.value, '$.type') = 'tool' AND json_extract(c.value, '$.name') IN (${named})
  ORDER BY 1, 4`;

const inputs = `
  SELECT id, seq, type,
    json_type(data, '$.metadata.automation') IS NOT NULL AS automation,
    json_extract(data, '$.metadata.source') AS source,
    json_extract(data, '$.metadata.state') AS state,
    json_extract(data, '$.metadata.callID') AS call,
    json_extract(data, '$.metadata.messageID') AS message,
    json_extract(data, '$.metadata.id') AS ledger,
    json_extract(data, '$.metadata.by') AS by,
    json_extract(data, '$.metadata.answers') AS answers,
    json_extract(data, '$.metadata.decisions') AS decisions,
    json_type(data, '$.metadata.instruction.paths') = 'array' AS notice
  FROM session_message
  WHERE session_id = ?1 AND type IN ('user', 'synthetic', 'idle', 'compaction', 'location-switched')
  ORDER BY seq`;

const settles = new Set(["question", "done", "publish", "workflow", "park"]);
const choices = new Set(["closed", "research", "archived", "cleanup", "recheck", "retro"]);
const statuses = new Set(["error", "running", "pending"]);
const verdicts = new Set(["approved", "hold", "changes"]);
const landings = new Set(["unused", "unknown"]);
const parks: Readonly<Record<string, State>> = {
  declined: "held",
  dismissed: "held",
  confirmed: "answered",
  continued: "answered",
  recheck: "answered",
  change: "answered",
};
const reviews: Readonly<Record<string, State>> = {
  dismissed: "held",
  delayed: "held",
  approved: "answered",
  recheck: "answered",
  revise: "answered",
  blocked: "answered",
  withdrawn: "withdrawn",
  interrupted: "withdrawn",
};
const keep = /^(?:keep open|not done)(?:\s+\(recommended\))?$/iu;
const identifier = /^[\w.:-]{1,128}$/u;

const object = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const list = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const array = (text: string | null) => (text === null ? [] : Option.getOrElse(list(text), () => []));
const Answers = Schema.NonEmptyArray(Schema.NonEmptyArray(Schema.String));
const answers = Schema.is(Answers);

function decided(value: unknown): Settled {
  if (!answers(value)) return { state: "ambiguous", detail: "unreadable answer" };
  return value.some((group) => group.some((answer) => keep.test(answer.trim())))
    ? { state: "held", detail: "keep" }
    : { state: "answered" };
}

const meta = (item: Item, key: string) => item.state?.metadata?.[key] ?? item.native?.metadata?.[key];

function finished(input: unknown) {
  if (!input || typeof input !== "object" || !("questions" in input) || !Array.isArray(input.questions)) return false;
  return input.questions.some(
    (question: unknown) =>
      !!question &&
      typeof question === "object" &&
      "header" in question &&
      typeof question.header === "string" &&
      question.header.trim().toLowerCase() === "finished",
  );
}

function asked(base: Omit<Draft, "tool">, item: Item): Draft {
  const tool = finished(item.state?.input) ? "finished" : "question";
  const status = item.state?.status ?? "";
  if (status !== "completed")
    return { ...base, tool, state: "ambiguous", detail: statuses.has(status) ? status : "unrecognized" };
  const sync = meta(item, "answers");
  return sync === undefined ? { ...base, tool } : { ...base, tool, detail: "sync", ...decided(sync) };
}

function offer(row: Call): Draft | undefined {
  let item: Item;
  try {
    item = JSON.parse(row.item);
  } catch {
    return;
  }
  const completed = item.state?.status === "completed";
  const base = {
    ref: `${row.message}#${row.position}`,
    call: item.id,
    seq: row.seq,
    at: row.seq,
    message: row.message,
  };
  const tool = known(item.name) ? tools[item.name] : undefined;
  if (tool === "question") return asked(base, item);
  if (tool === "terminal")
    return completed && meta(item, "choice") === "manual"
      ? { ...base, tool, state: "held", detail: "manual" }
      : undefined;
  if (tool === "done" || tool === "publish" || tool === "workflow")
    return completed && meta(item, "handoff") === tool ? { ...base, tool } : undefined;
}

function published(note: Input): Settled {
  if (note.state === "rejected") return { state: "answered", detail: "incomplete" };
  const decisions = array(note.decisions);
  if (note.state !== "answered" || !decisions.length || decisions.some((value) => !verdicts.has(String(value))))
    return { state: "unknown", detail: "unrecognized" };
  if (decisions.includes("hold")) return { state: "held", detail: "hold" };
  return { state: "answered", detail: decisions.includes("changes") ? "changes" : "approved" };
}

const recognized = (states: Readonly<Record<string, State>>, state: string | null): Settled =>
  state !== null && Object.hasOwn(states, state)
    ? { state: states[state], detail: state }
    : { state: "unknown", detail: "unrecognized" };

const settlers: Record<"question" | "done" | "publish" | "workflow", (note: Input) => Settled> = {
  done: ({ state }) => {
    if (state !== null && choices.has(state)) return { state: "answered", detail: state };
    return state === "withdrawn" ? { state: "withheld" } : { state: "unknown", detail: "unrecognized" };
  },
  publish: published,
  workflow: ({ state }) => recognized(reviews, state),
  question: (note) => {
    if (note.by !== null && note.by !== "user") return { state: "other", detail: "non-user" };
    if (note.state === "answered")
      return decided(note.answers === null ? undefined : Option.getOrUndefined(list(note.answers)));
    if (note.state === "dismissed") return { state: "held", detail: "dismissed" };
    if (note.state === "withdrawn") return { state: "withdrawn", detail: "mail" };
    if (note.state === "failed") return { state: "ambiguous", detail: "dropped" };
    return { state: "unknown", detail: "unrecognized" };
  },
};

const owner = (draft: Draft) =>
  draft.tool === "done" || draft.tool === "publish" || draft.tool === "workflow" ? draft.tool : "question";

function kind(input: Input, own?: number) {
  if (input.seq === own) return;
  if (input.type === "user") return input.automation ? "automation" : "user";
  if (input.type === "compaction") return "compaction";
  if (input.type === "location-switched") return "moved";
  if (input.type !== "synthetic") return;
  if (input.source === "mail") return "mail";
  if (input.source === "question" && input.state === "check") return "check";
  if (input.source !== null && settles.has(input.source)) return "answer";
  if (input.source === null && input.notice) return;
  return "note";
}

const landing = (note: Input, matched: readonly Input[]) =>
  note.source === "publish" &&
  note.state !== null &&
  landings.has(note.state) &&
  matched.some((prior) => prior.seq < note.seq && prior.state === "answered");

function pair(draft: Draft, notes: readonly Input[], messages: readonly Input[], repeated: boolean) {
  if (draft.state) return;
  const matched = notes.filter(
    (note) =>
      note.seq > draft.seq &&
      note.source === owner(draft) &&
      note.state !== "check" &&
      note.call === draft.call &&
      (owner(draft) !== "question" || note.message === null || note.message === draft.message),
  );
  const own = matched.filter((note) => !landing(note, matched));
  const [note] = own;
  if (!draft.call || repeated || own.length > 1) Object.assign(draft, { state: "unknown", detail: "conflict" });
  else if (note) Object.assign(draft, settlers[owner(draft)](note), { at: note.seq, note: note.seq });
  else
    Object.assign(draft, {
      state: messages.some((input) => input.type === "idle" && input.seq > draft.seq) ? "open" : "queued",
    });
}

function cleanup(draft: Draft, messages: readonly Input[]) {
  if (draft.tool !== "done") return false;
  const prior = messages.findLast(
    (input) => input.seq < draft.seq && !(input.type === "synthetic" && input.source === null && input.notice),
  );
  return prior?.source === "done" && prior.state === "cleanup";
}

function noted(note: Input): Draft | undefined {
  const base = { ref: note.id, seq: note.seq, at: note.seq, note: note.seq };
  if (note.source === "question" && note.state !== "check" && note.call === null)
    return { ...base, tool: "ledger", state: "unknown", detail: "ledger" };
  if (note.source === "park") return { ...base, tool: "park", ...recognized(parks, note.state) };
}

function episodes(db: Database, id: string) {
  const messages = db.query<Input, [string]>(inputs).all(id);
  const notes = messages.filter((input) => input.type === "synthetic" && input.source && settles.has(input.source));
  const drafts = db
    .query<Call, [string]>(calls)
    .all(id)
    .flatMap((row) => offer(row) ?? []);
  const repeats = Map.groupBy(drafts, (draft) => draft.call);
  for (const draft of drafts) {
    pair(draft, notes, messages, (repeats.get(draft.call)?.length ?? 0) > 1);
    if ((draft.state === "open" || draft.state === "queued") && cleanup(draft, messages)) draft.detail = "cleanup";
  }
  drafts.push(...notes.flatMap((note) => noted(note) ?? []));
  const shape = (draft?: Draft): Episode | undefined => {
    if (!draft?.state) return;
    const { at, note, message, state, call, ...rest } = draft;
    const after = [...new Set(messages.filter((input) => input.seq > at).flatMap((input) => kind(input, note) ?? []))];
    return {
      ...rest,
      ...(call && identifier.test(call) && { call }),
      ...(note !== undefined && { settled: note }),
      state,
      after,
    };
  };
  const user = messages.findLast((input) => input.type === "user" && !input.automation)?.seq ?? -1;
  const latest = (found: Draft | undefined, draft: Draft) =>
    !found || draft.at > found.at || (draft.at === found.at && draft.seq > found.seq) ? draft : found;
  const finish = drafts.findLast((draft) => draft.tool === "done" || draft.tool === "finished");
  const hold = drafts
    .filter(
      (draft) => draft.tool !== "done" && draft.tool !== "finished" && draft.state !== "answered" && draft.at > user,
    )
    .reduce<Draft | undefined>(latest, undefined);
  const gaps = [
    drafts.some((draft) => draft.tool === "ledger") && "ledger not read",
    [finish, hold].some((draft) => draft?.state === "unknown" && draft.tool !== "ledger") && "decision unreadable",
  ].filter((gap) => typeof gap === "string");
  return { finish: shape(finish), hold: shape(hold), gaps };
}

function assigned(row: Root, metadata: Readonly<Record<string, unknown>> | null): Scanned["role"] | undefined {
  if (metadata?.sessionRole === undefined) return "none";
  const assignment = recover({ id: row.id, title: row.title ?? undefined, metadata });
  if (!assignment) return "invalid";
  return assignment.role === "contributor" && assignment.term === "task" ? "task" : undefined;
}

function candidate(row: Root) {
  if (row.id.startsWith("ses_aut_") || tag(row.title ?? undefined)?.state) return;
  const metadata = row.metadata === null ? null : Option.getOrUndefined(object(row.metadata));
  if (metadata === undefined) return { row, metadata, role: "unknown" as const };
  const session = { id: row.id, parentID: null, title: row.title ?? undefined, metadata, time: {} };
  if (metadata?.automation || !eligible(session)) return;
  const found = assigned(row, metadata);
  return found && { row, metadata, role: found };
}

function remarks(row: Root, metadata: Readonly<Record<string, unknown>> | null | undefined, role: Scanned["role"]) {
  const outcome = row.outcome === "failed" || row.outcome === "interrupted" ? row.outcome : "other";
  return [
    role === "invalid" && "role invalid",
    row.busy === null && "draft",
    !!row.revert && "revert",
    row.outcome !== null && row.outcome !== "succeeded" && `outcome ${outcome}`,
    metadata?.pinned === true && "pinned",
  ].filter((note) => typeof note === "string");
}

function evidence(
  db: Database,
  raw: string,
  { row, metadata, role }: NonNullable<ReturnType<typeof candidate>>,
  stops: ReturnType<typeof stopped>,
): Scanned {
  const tree = db
    .query<Member & { reasons: string }, [string]>(family(raw))
    .all(row.id)
    .map(({ reasons: active, ...member }) => ({ member, active: active ? active.split(",") : [] }));
  const park = metadata?.park === undefined ? undefined : parked(metadata)?.wake.kind;
  const { finish, hold, gaps } = episodes(db, row.id);
  return {
    id: row.id,
    title: row.title,
    directory: row.directory,
    updated: row.updated,
    role,
    activity: [...new Set(tree.flatMap(({ active }) => active))],
    ...(park && { park }),
    frozen: holds(db, { id: row.id, metadata }),
    proposal: metadata?.parkAsk !== undefined,
    attention: !!attention({ id: row.id, title: row.title ?? undefined, metadata, time: {} }),
    stopped: !park && !!stops(row.id),
    notes: remarks(row, metadata, role),
    gaps: [
      ...(metadata === undefined ? ["metadata unreadable"] : []),
      ...(metadata?.park !== undefined && !park ? ["park unreadable"] : []),
      ...gaps,
    ],
    ...(finish && { finish }),
    ...(hold && { hold }),
    members: tree.map(({ member }) => member),
  };
}

export const scan: Reader = (db, args, raw) => {
  const offset = args.offset ?? 0;
  const stops = stopped(db);
  return db
    .query<Root, []>(roster)
    .all()
    .flatMap((row) => candidate(row) ?? [])
    .slice(offset, offset + args.limit)
    .map((found) => evidence(db, raw, found, stops));
};
