import type { Database } from "bun:sqlite";
import type { Plugin } from "@opencode/plugin";
import { Option, Schema } from "effect";
import { api, hasRunner, id as ledgerID, type Row } from "../question/rpc.ts";
import type { Scanned } from "./idle.ts";

export type Notice = { id: string; at: number; state: string; user: boolean; recent: boolean };

export type Read = { rows: readonly Row[]; omitted: number } | "failed";

export type Asked = {
  ref: string;
  from?: "root" | "child";
  state: "open" | "held" | "other" | "unknown";
  detail: string;
  at?: string;
};

type Root = Pick<Scanned, "id" | "members" | "notices" | "spoke">;

const waits = new Set(["check", "run", "approval", "blocking", "wait"]);
const notified = new Set(["asked", "restated", "answered", "closed", "reopened"]);

export const holds = /^(?:hold|keep open|not done|not now|decline)(?:\s+\(recommended\))?$/iu;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const list = (text: string | null) => (text === null ? [] : Option.getOrElse(decode(text), () => []));

const ledgered = `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT child.id FROM session_v2 AS child JOIN tree ON child.parent_id = tree.id
  )
  SELECT m.time_created AS created,
    json_extract(m.data, '$.metadata.state') AS state,
    json_extract(m.data, '$.metadata.id') AS ledger,
    json_extract(m.data, '$.metadata.ids') AS ids,
    json_extract(m.data, '$.metadata.by') AS by
  FROM session_message AS m
  WHERE m.session_id IN (SELECT id FROM tree) AND m.type = 'synthetic'
    AND json_extract(m.data, '$.metadata.source') = 'question'
    AND json_type(m.data, '$.metadata.callID') IS NULL
    AND coalesce(json_extract(m.data, '$.metadata.state'), '') != 'check'
  ORDER BY m.time_created, m.session_id, m.seq`;

type Told = { created: number; state: string | null; ledger: unknown; ids: string | null; by: unknown };

export function told(db: Database, root: string, members: ReadonlySet<string>, spoke?: number) {
  const rows = db.query<Told, [string]>(ledgered).all(root);
  const found: Notice[] = [];
  const outside = new Set<string>();
  let unreadable = false;
  for (const row of rows) {
    const ids = row.state === "restated" ? list(row.ids) : [row.ledger];
    const valid = ids.filter((id): id is string => typeof id === "string" && ledgerID.test(id));
    const recent = spoke === undefined || row.created > spoke;
    if (recent && (!valid.length || valid.length !== ids.length)) unreadable = true;
    if (row.state === "asked" && (typeof row.by !== "string" || !members.has(row.by)))
      for (const id of valid) outside.add(id);
    const state = row.state !== null && notified.has(row.state) ? row.state : "unrecognized";
    found.push(...valid.map((id) => ({ id, at: row.created, state, user: row.by === "user", recent })));
  }
  return { found: found.filter((notice) => !outside.has(notice.id)), unreadable };
}

export const read = (ctx: Plugin.Context, scope: { root?: string; since?: number } = {}): Promise<Read> =>
  ctx
    .rpc(api)
    .list({ ...scope, since: scope.since ?? 0 })
    .then(
      ({ questions, omitted }) => ({ rows: questions, omitted }),
      () => "failed" as const,
    );

export function coverage(found: Read, spoke?: number) {
  if (found === "failed") return "none";
  if (!found.omitted) return "whole";
  const settled = found.rows.flatMap((row) => (row.state === "open" ? [] : [row.settled?.at ?? row.at]));
  if (!settled.length) return "none";
  return spoke !== undefined && spoke >= Math.min(...settled) ? "whole" : "partial";
}

export function unlisted({ notices }: Pick<Root, "notices">, found: Read) {
  if (found === "failed") return false;
  const listed = new Set(found.rows.map((row) => row.id));
  const last = new Map(notices.map((notice) => [notice.id, notice]));
  return [...last.values()].some(
    (notice) => notice.recent && notice.user && notice.state === "answered" && !listed.has(notice.id),
  );
}

export const pending = (asked: Asked) => asked.state === "open" && waits.has(asked.detail);

export const named = (asked: Asked) => `${asked.from === "child" ? "child question" : "question"} ${asked.detail}`;

function kind(row: Row) {
  if (row.check) return "check";
  if (hasRunner(row)) return "run";
  if (row.approval) return "approval";
  if (row.blocking) return "blocking";
  return row.wait ? "wait" : "advisory";
}

const iso = (at: number) => new Date(at).toISOString();

function recorded(row: Row, root: string, spoke?: number): Asked | undefined {
  const base = { ref: row.id, from: row.asker === root ? "root" : "child" } as const;
  if (row.state === "open") return { ...base, state: "open", detail: kind(row), at: iso(row.reopened ?? row.at) };
  const { settled } = row;
  if (!settled) return { ...base, state: "unknown", detail: "unreadable" };
  if (spoke !== undefined && settled.at <= spoke) return;
  const at = iso(settled.at);
  if (settled.by !== "user")
    return { ...base, state: "other", detail: `${settled.by === row.asker ? "asker" : "session"} ${row.state}`, at };
  if (row.state === "closed") return { ...base, state: "held", detail: "set aside", at };
  const said = [...(settled.choices ?? []), ...(settled.text === undefined ? [] : [settled.text])];
  return said.some((text) => holds.test(text.trim())) ? { ...base, state: "held", detail: "keep", at } : undefined;
}

function remembered(last: Notice, covered: boolean): Asked | undefined {
  if (!last.recent) return;
  const base = { ref: last.id, at: iso(last.at) };
  if (last.state === "closed" && last.user) return { ...base, state: "held", detail: "set aside" };
  if (last.state === "answered" && last.user) return { ...base, state: "unknown", detail: "answer unread" };
  if (last.state === "answered" || last.state === "closed")
    return { ...base, state: "other", detail: `session ${last.state}` };
  return covered ? undefined : { ...base, state: "unknown", detail: "unread" };
}

export function reconcile({ id, members, notices, spoke }: Root, found: Read) {
  const visible = new Set(members.map((member) => member.id));
  const covered = coverage(found, spoke);
  const rows = found === "failed" ? [] : found.rows.filter((row) => row.root === id);
  const shown = rows.filter((row) => visible.has(row.asker));
  const hidden = rows.filter(
    (row) => !visible.has(row.asker) && (row.state === "open" || spoke === undefined || (row.settled?.at ?? 0) > spoke),
  );
  const listed = new Set(rows.map((row) => row.id));
  const last = new Map(notices.map((notice) => [notice.id, notice]));
  const questions = [
    ...shown.flatMap((row) => recorded(row, id, spoke) ?? []),
    ...[...last.values()]
      .filter((notice) => !listed.has(notice.id))
      .flatMap((notice) => remembered(notice, covered !== "none") ?? []),
  ].toSorted((a, b) => a.ref.localeCompare(b.ref));
  const gaps = [
    found === "failed" && "ledger unreadable",
    found !== "failed" &&
      (covered === "none" || (covered === "partial" && unlisted({ notices }, found))) &&
      "ledger incomplete",
    covered === "partial" && "ledger partial",
    hidden.length > 0 && "ledger unmatched",
    questions.some((asked) => asked.detail === "unreadable") && "ledger row unreadable",
  ].filter((gap) => typeof gap === "string");
  return { questions, gaps };
}
