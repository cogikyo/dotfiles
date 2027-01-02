import type { Database } from "bun:sqlite";
import { Option, Schema } from "effect";
import type { running } from "../run/state.ts";
import { reader as setAside } from "./aside.ts";
import { current, resolved } from "./choices.ts";
import { halts, holds, humanInput } from "./hold.ts";
import { told, type Notice } from "./ledger.ts";
import { decided, landing, noted, settlers } from "./notes.ts";
import { parked } from "./park.ts";
import { reasons } from "./live.ts";
import { eligible, taskRole } from "./roles.ts";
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
  tool: "question" | "finished" | "done" | "publish" | "workflow" | "park";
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
  queued: boolean;
  aside: boolean;
  park?: string;
  frozen: boolean;
  halted: boolean;
  proposal: boolean;
  stopped: boolean;
  notes: string[];
  gaps: string[];
  finish?: Episode;
  hold?: Episode;
  members: Member[];
  notices: Notice[];
  spoke?: number;
  idle?: number;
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

export type Input = {
  id: string;
  seq: number;
  created: number;
  type: string;
  human: number;
  source: string | null;
  state: string | null;
  call: unknown;
  message: unknown;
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

export type Draft = Omit<Episode, "state" | "after"> & { state?: State; message?: string; at: number; note?: number };

const tools = {
  question: "question",
  mcp_opencode_question: "question",
  done: "done",
  mcp_opencode_done: "done",
  publish: "publish",
  mcp_opencode_publish: "publish",
  workflow: "workflow",
} as const;

const known = (name?: string): name is keyof typeof tools => name !== undefined && Object.hasOwn(tools, name);

const named = Object.keys(tools)
  .map((name) => `'${name}'`)
  .join(", ");

const roster = `
  SELECT id, title, directory, metadata, time_updated AS updated, time_busy AS busy,
    idle_outcome AS outcome, revert IS NOT NULL AS revert
  FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY id`;

const family = (raw: string, active?: ReturnType<typeof running>) => `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT child.id FROM session_v2 AS child JOIN tree ON child.parent_id = tree.id
  )
  SELECT s.id, s.directory, s.workspace_id AS workspace, s.time_idle AS idle, s.doorbell, ${reasons("s", raw, active)} AS reasons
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

const inputs = (client?: "lab") => `
  SELECT id, seq, time_created AS created, type,
    (${humanInput("data", client)}) AS human,
    json_extract(data, '$.metadata.source') AS source,
    json_extract(data, '$.metadata.state') AS state,
    json_extract(data, '$.metadata.callID') AS call,
    json_extract(data, '$.metadata.messageID') AS message,
    json_extract(data, '$.metadata.by') AS by,
    json_extract(data, '$.metadata.answers') AS answers,
    json_extract(data, '$.metadata.decisions') AS decisions,
    json_type(data, '$.metadata.instruction.paths') = 'array' AS notice
  FROM session_message
  WHERE session_id = ?1 AND type IN ('user', 'synthetic', 'idle', 'compaction', 'location-switched')
  ORDER BY seq`;

const settles = new Set(["question", "done", "publish", "workflow", "park"]);
const statuses = new Set(["error", "running", "pending"]);
const identifier = /^[\w.:-]{1,128}$/u;

const object = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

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
  if (tool === "done" || tool === "publish" || tool === "workflow")
    return completed && meta(item, "handoff") === tool ? { ...base, tool } : undefined;
}

const owner = (draft: Draft) =>
  draft.tool === "done" || draft.tool === "publish" || draft.tool === "workflow" ? draft.tool : "question";

function kind(input: Input, own?: number) {
  if (input.seq === own) return;
  if (input.type === "user") return input.human ? "user" : "automation";
  if (input.type === "compaction") return "compaction";
  if (input.type === "location-switched") return "moved";
  if (input.type !== "synthetic") return;
  if (input.source === "question") return input.state === "check" ? "check" : input.call === null ? "ledger" : "answer";
  if (input.source === "mail") return "mail";
  if (input.source !== null && settles.has(input.source)) return "answer";
  if (input.source === null && input.notice) return;
  return "note";
}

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
  const own = matched.filter(
    (note) =>
      !landing(note, matched) && (note.source !== "publish" || note.state !== "withdrawn" || note === matched.at(-1)),
  );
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

function episodes(db: Database, id: string, client?: "lab") {
  const messages = db.query<Input, [string]>(inputs(client)).all(id);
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
  const spoke = messages.findLast((input) => input.human);
  const user = spoke?.seq ?? -1;
  const latest = (found: Draft | undefined, draft: Draft) =>
    !found || draft.at > found.at || (draft.at === found.at && draft.seq > found.seq) ? draft : found;
  const finish = drafts.findLast((draft) => draft.tool === "done" || draft.tool === "finished");
  const hold = drafts
    .filter(
      (draft) => draft.tool !== "done" && draft.tool !== "finished" && draft.state !== "answered" && draft.at > user,
    )
    .reduce<Draft | undefined>(latest, undefined);
  const gaps = [finish, hold].some((draft) => draft?.state === "unknown") ? ["decision unreadable"] : [];
  return { finish: shape(finish), hold: shape(hold), gaps, spoke: spoke?.created };
}

export function assigned(
  row: Pick<Root, "id" | "title">,
  metadata: Readonly<Record<string, unknown>> | null,
): Scanned["role"] | undefined {
  if (metadata?.origin === "telegram") return undefined;
  return taskRole({ id: row.id, title: row.title ?? undefined, metadata });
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
  const choice = current();
  return [
    role === "invalid" && "role invalid",
    row.busy === null && "draft",
    !!row.revert && "revert",
    row.outcome !== null && row.outcome !== "succeeded" && `outcome ${outcome}`,
    choice && resolved(choice, { id: row.id, metadata }).source === "pin" && "pinned",
  ].filter((note) => typeof note === "string");
}

function flags(
  db: Database,
  { row, metadata, role }: NonNullable<ReturnType<typeof candidate>>,
  park: string | undefined,
  read: { stops: ReturnType<typeof stopped>; aside: ReturnType<typeof setAside> },
) {
  return {
    aside: (role === "task" || role === "none") && read.aside(row.id),
    frozen: holds(db, { id: row.id, metadata }),
    halted: !!halts(db, { id: row.id, metadata }),
    proposal: metadata?.parkAsk !== undefined,
    stopped: !park && !!read.stops(row.id),
  };
}

const rootSynthetic = (tree: readonly { member: Member; doorbell: number; active: string[] }[], id: string) =>
  tree.some(
    ({ member, doorbell, active }) =>
      member.id === id && !doorbell && active.length === 1 && active[0] === "queued synthetic",
  ) && tree.every(({ member, active }) => member.id === id || active.length === 0);

function evidence(
  db: Database,
  query: { tree: string; client?: "lab" },
  found: NonNullable<ReturnType<typeof candidate>>,
  read: { stops: ReturnType<typeof stopped>; aside: ReturnType<typeof setAside> },
): Scanned {
  const { row, metadata, role } = found;
  const tree = db
    .query<Member & { idle: number | null; doorbell: number; reasons: string }, [string]>(query.tree)
    .all(row.id)
    .map(({ reasons: active, idle, doorbell, ...member }) => ({
      member,
      idle,
      doorbell,
      active: active ? active.split(",") : [],
    }));
  const park = metadata?.park === undefined ? undefined : parked(metadata)?.wake.kind;
  const { finish, hold, gaps, spoke } = episodes(db, row.id, query.client);
  const members = new Set(tree.map(({ member }) => member.id));
  const notices = told(db, row.id, members, spoke);
  const idle = Math.max(...tree.flatMap((member) => member.idle ?? []));
  return {
    id: row.id,
    title: row.title,
    directory: row.directory,
    updated: row.updated,
    role,
    activity: [...new Set(tree.flatMap(({ active }) => active))],
    queued: rootSynthetic(tree, row.id),
    ...(park && { park }),
    ...flags(db, found, park, read),
    notes: remarks(row, metadata, role),
    gaps: [
      ...(metadata === undefined ? ["metadata unreadable"] : []),
      ...(metadata?.park !== undefined && !park ? ["park unreadable"] : []),
      ...gaps,
      ...(notices.unreadable ? ["ledger notice unreadable"] : []),
    ],
    ...(finish && { finish }),
    ...(hold && { hold }),
    members: tree.map(({ member }) => member),
    notices: notices.found,
    ...(spoke !== undefined && { spoke }),
    ...(Number.isFinite(idle) && { idle }),
  };
}

export function scan(
  db: Database,
  args: { offset?: number | null; limit: number },
  raw: string,
  scope?: { roots: ReadonlySet<string>; runs: ReturnType<typeof running>; client: "lab" },
) {
  const offset = args.offset ?? 0;
  const read = { stops: stopped(db), aside: setAside(db) };
  return db
    .query<Root, []>(roster)
    .all()
    .filter((row) => !scope || scope.roots.has(row.id))
    .flatMap((row) => candidate(row) ?? [])
    .slice(offset, offset + args.limit)
    .map((found) => evidence(db, { tree: family(raw, scope?.runs), client: scope?.client }, found, read));
}
