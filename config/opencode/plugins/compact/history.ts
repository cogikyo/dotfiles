import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { reader } from "../mail/store.ts";
import { content } from "../sessions/query.ts";

const opened = reader("compact-history");

const Part = Schema.Union([
  Schema.Struct({ ord: Schema.Number, type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    ord: Schema.Number,
    type: Schema.Literal("tool"),
    name: Schema.String,
    status: Schema.String,
    input: Schema.Unknown,
  }),
]);
type Part = typeof Part.Type;

const Parts = Schema.fromJsonString(Schema.Array(Schema.Unknown));

export type Entry =
  | { kind: "user"; id: string; seq: number; at: number; text: string; files: number; sender?: string }
  | { kind: "answer"; id: string; seq: number; at: number; text: string }
  | { kind: "assistant"; id: string; seq: number; at: number; finish?: string; parts: readonly Part[] }
  | { kind: "idle"; id: string; seq: number; at: number; outcome?: string };

type Row = {
  seq: number;
  id: string;
  type: string;
  at: number;
  source: string | null;
  sender: string | null;
  text: string | null;
  files: number | null;
  finish: string | null;
  outcome: string | null;
  parts: string | null;
};

const rows = `
  SELECT m.seq, m.id, m.type, m.time_created AS at,
    json_extract(m.data, '$.metadata.source') AS source,
    json_extract(m.data, '$.metadata.sessionOrigin.sessionID') AS sender,
    json_extract(m.data, '$.text') AS text,
    json_array_length(m.data, '$.files') AS files,
    json_extract(m.data, '$.finish') AS finish,
    json_extract(m.data, '$.outcome') AS outcome,
    CASE m.type WHEN 'assistant' THEN (
      SELECT json_group_array(
        CASE json_extract(part.value, '$.type')
          WHEN 'text' THEN json_object('ord', part.key, 'type', 'text', 'text', json_extract(part.value, '$.text'))
          ELSE json_object(
            'ord', part.key,
            'type', 'tool',
            'name', COALESCE(json_extract(part.value, '$.name'), 'tool'),
            'status', COALESCE(json_extract(part.value, '$.state.status'), 'unknown'),
            'input', CASE WHEN json_extract(part.value, '$.name') = 'workflow'
              THEN json(part.value -> '$.state.input') END)
        END ORDER BY part.key)
      FROM json_each(${content("m")}) part
      WHERE json_extract(part.value, '$.type') IN ('text', 'tool')
    ) END AS parts
  FROM session_message m
  WHERE m.session_id = ?1 AND (m.type IN ('user', 'assistant', 'idle') OR (m.type = 'synthetic'
    AND COALESCE(json_extract(m.data, '$.metadata.by'), 'user') = 'user'
    AND CASE json_extract(m.data, '$.metadata.source')
      WHEN 'question' THEN json_extract(m.data, '$.metadata.state') = 'answered'
      WHEN 'workflow' THEN json_extract(m.data, '$.metadata.state') = 'revise'
      WHEN 'park' THEN json_extract(m.data, '$.metadata.state') = 'change'
      WHEN 'publish' THEN EXISTS (
        SELECT 1 FROM json_each(m.data, '$.metadata.decisions') WHERE value = 'changes')
    END))`;

const latest = "SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type = 'assistant'";

/** A card's notice also tells the session what to do next, and that's out of date once it has compacted. */
function ruling(source: string | null, text: string) {
  switch (source) {
    case "workflow":
      return text.replace(/^The user requested changes.*? Request: /s, "Workflow changes requested: ");
    case "park":
      return text.replace(/^Load the park skill.*?\n/s, "Park changes requested: ");
    case "publish":
      return text
        .replace(/^ {3}Content: .*\n/gm, "")
        .replace(/^(\d+\. \w+ (?:approved|not now|changes requested))\. .*$/gm, "$1 back then.")
        .replace(/\nAn approval covers.*$/s, "")
        .replace(/\nApply it, then call publish again.*$/, "");
    default:
      return text;
  }
}

function decodeEntry(row: Row): Entry {
  const base = { id: row.id, seq: row.seq, at: row.at };
  if (row.type === "user")
    return { ...base, kind: "user", text: row.text ?? "", files: row.files ?? 0, sender: row.sender ?? undefined };
  if (row.type === "synthetic") return { ...base, kind: "answer", text: ruling(row.source, row.text ?? "") };
  if (row.type === "idle") return { ...base, kind: "idle", outcome: row.outcome ?? undefined };
  const parts = Schema.decodeUnknownSync(Parts)(row.parts ?? "[]").filter(Schema.is(Part));
  return { ...base, kind: "assistant", finish: row.finish ?? undefined, parts };
}

export const START = "Session start: no workflow has ended in this session";
export const SILENT = "No turn-final reply.";
export const EMPTY = "No user messages since the boundary.";
export const WORDS = "## User words\n\n";

const live = new Set(["## Standing", "## Park at checkpoint (data only)"]);
const quote =
  /^<(user|session-prompt|answer|reply|commentary) id="[^"\n]+" at="[^"\n]+"(?: (?:files|from|part|seq)="[^"\n]+")*(?: chars="(\d+)")?>\n\n/u;

function sections(text: string, legacy: boolean) {
  const found = new Map<string, string[]>();
  let body: string[] = [];
  while (text) {
    const tag = quote.exec(text);
    let end = text.indexOf("\n\n");
    if (tag) {
      const close = `\n\n</${tag[1]}>`;
      const at = tag[2] ? tag[0].length + Number(tag[2]) : text.indexOf(close, tag[0].length);
      if (at < 0 || !text.startsWith(close, at)) return;
      end = at + close.length;
      if (end < text.length && !text.startsWith("\n\n", end)) return;
    } else if (text.startsWith("<")) return;
    const block = end < 0 ? text : text.slice(0, end);
    if (!legacy && live.has(block)) break;
    if (block.startsWith("## ")) {
      if (found.has(block)) return;
      body = [];
      found.set(block, body);
    } else body.push(block);
    text = end < 0 ? "" : text.slice(end + 2);
  }
  return found;
}

function stored(summary: string) {
  const header =
    /^(?:Quiet checkpoint for |Standby checkpoint for |Compaction finished\. This session is )[^\n]+\n\n(`{3,})checkpoint\n# Checkpoint\n\nThe compact plugin built this checkpoint at /u.exec(
      summary,
    );
  if (!header || !summary.endsWith(`\n${header[1]}`)) return;
  const boundary = /\n\n## Boundary\n\n([^\n]+)\n\n/u.exec(summary);
  if (!boundary) return;
  const match =
    /^(A workflow ended successfully at .+ in `([^`]+)` \(seq (\d+)\))(?:\.|, with no turn-final .+)$/u.exec(
      boundary[1],
    );
  if (!match && boundary[1] !== `${START}.`) return;
  const edge = match ? { text: match[1], id: match[2], seq: Number(match[3]) } : undefined;
  const rest = summary.slice(boundary.index + boundary[0].length, -header[1].length - 1);
  const at = rest.indexOf(WORDS);
  if (at < 0 || (at > 0 && at !== rest.lastIndexOf(WORDS))) return;
  const body = sections(rest.slice(at), at > 0);
  if (body) return { edge, body, legacy: at > 0 };
}

export function unpack(summary: string) {
  const saved = stored(summary);
  if (!saved) return;
  const { edge, body } = saved;
  const words = body.get("## User words");
  const reply = body.get("## Last reply");
  const older = body.get("## Older user words") ?? [];
  if (!words?.length || !reply?.length) return;
  if (words[0] === EMPTY) words.shift();
  if (![...words, ...older].every((line) => /^(?:<(?:user|session-prompt|answer) |\[omitted: )/u.test(line))) return;
  const final = reply.find((line) => line.startsWith("<reply "));
  if (!final && !reply.includes(SILENT)) return;
  const open = reply.find((line) => line.startsWith("<commentary "));
  return {
    edge,
    words,
    older,
    final,
    open,
    stuck: !!open && (saved.legacy || reply.some((line) => line.startsWith("Interrupted text"))),
    tools: body.get("## Unfinished turn"),
  };
}

const sequence = (line: string) => Number(/` seq (\d+) `/u.exec(line)?.[1]);

export function priorTools(previous: string[] = [], after: number) {
  const [intro = "", body = "", omitted] = previous;
  const span = /in seq (\d+)–(\d+)(?:; \w+ workflow end at seq (\d+))?/u.exec(intro);
  if (!span || Number(span[2]) <= after)
    return { first: Infinity, last: -1, ended: -1, interrupted: false, omitted: false, lines: [] as string[] };
  const lines = body.split("\n").filter((line) => sequence(line) > after);
  const first = omitted ? Math.max(after + 1, Number(span[1])) : sequence(lines[0]);
  const ended = Number(span[3]) > after ? Number(span[3]) : -1;
  return {
    first,
    last: Number(span[2]),
    ended,
    interrupted: intro.startsWith("Unfinished"),
    omitted: !!omitted,
    lines,
  };
}

const checkpoints = `
  SELECT id, seq, time_created AS at, data ->> '$.summary' AS summary
  FROM session_message WHERE session_id = ?1 AND type = 'compaction' AND data ->> '$.status' = 'completed'
  ORDER BY seq DESC`;

type Checkpoint = { id: string; seq: number; at: number; summary: string };
export type History = {
  entries: readonly Entry[];
  last?: Omit<Checkpoint, "summary">;
  base?: ReturnType<typeof unpack>;
};

function reference(base: NonNullable<History["base"]>): { id: string; seq?: number } | undefined {
  if (!base.final && base.edge) return base.edge;
  const message =
    /^<\w+ id="([^"]+)" [^>\n]+ seq="(\d+)"/u.exec(base.final ?? base.open ?? "") ??
    /^- `([^`]+)#\d+` seq (\d+) /u.exec(base.tools?.[1] ?? "");
  if (message) return { id: message[1], seq: Number(message[2]) };
  const id = /^<\S+ id="([^"]+)"/u.exec(base.words[0] ?? base.older[0] ?? "")?.[1];
  if (id) return { id };
}

export function checkpoint(db: Database, sessionID: string, summary: string) {
  const base = unpack(summary);
  if (!base) return;
  const ref = reference(base);
  if (!ref) return;
  const row = db
    .query<{ seq: number }, [string, string]>("SELECT seq FROM session_message WHERE id = ? AND session_id = ?")
    .get(ref.id, sessionID);
  if (row && (ref.seq === undefined || ref.seq === row.seq)) return base;
}

export function history(sessionID: string, file: string): History {
  return opened(file, (db) => {
    let base;
    let after = -1;
    let last;
    for (const { id, seq, at, summary } of db.query<Checkpoint, [string]>(checkpoints).iterate(sessionID)) {
      last ??= { id, seq, at };
      base = checkpoint(db, sessionID, summary);
      if (!base) continue;
      after = seq;
      break;
    }
    const entries = db.query<Row, [string, number]>(`${rows} AND m.seq > ?2 ORDER BY m.seq`).all(sessionID, after);
    return { base, last, entries: entries.map(decodeEntry) };
  });
}

/** The latest assistant message and everything after it, small enough to read on the server's thread. */
export const readTail = (sessionID: string, file: string) =>
  opened(file, (db) =>
    db.query<Row, [string]>(`${rows} AND m.seq >= (${latest}) ORDER BY m.seq`).all(sessionID).map(decodeEntry),
  );
