import type { Database } from "bun:sqlite";
import { below, flagged, type Link } from "./query.ts";
import type { Row } from "./steps.ts";

export const unfinished = -1;

export type Live = Link & { created: number; updated: number; seq: number | null };
type Seen = Pick<Link, "id" | "parent" | "fork"> & {
  seq: number | null;
  updated: number;
  checked: number;
  since: number;
  flagged: number;
  gone: number;
  hidden: number | null;
  rev: number;
  first: number | null;
};
type Step = Row & { id: string; position: number };
type Stored = Step & { rev: number; removed: "reverted" | "deleted" | null; stale: number };
type Placed = Pick<Stored, "id" | "source" | "session" | "created" | "removed">;
export type Changes = ReturnType<typeof changes>;

export const columns = [
  "source",
  "session",
  "updated",
  "created",
  "completed",
  "streamed",
  "tool",
  "inline_tool",
  "provider",
  "model",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost_usd",
  "coverage",
  "recovered_output",
  "recovered_reasoning",
  "recovered_cache_read",
] as const satisfies (keyof Row)[];
const sent = columns.filter((name) => name !== "updated");
const stored = ["id", "position", "rev", ...columns];
const facts = [
  "id",
  "seq",
  "updated",
  "checked",
  "parent",
  "fork",
  "since",
  "flagged",
  "gone",
  "hidden",
  "rev",
  "first",
] as const satisfies (keyof Seen)[];

const insert = (into: string, names: readonly string[]) =>
  `INSERT OR REPLACE INTO ${into} (${names.join()}) VALUES (${names.map((name) => `$${name}`).join()})`;

function census(before: Map<string, Seen>, live: Live[]) {
  const sessions = new Map(Array.from(before, ([id, had]) => [id, { ...had }]));
  for (const session of live) {
    const { id, parent, fork, created } = session;
    const had = before.get(id);
    sessions.set(id, {
      ...(had ?? { id, updated: 0, checked: 0, hidden: null, rev: 0, first: null }),
      seq: !had || had.gone ? unfinished : had.seq,
      parent,
      fork,
      since: fork === null ? 0 : created,
      flagged: Number(flagged(session)),
      gone: 0,
    });
  }
  const all = Array.from(sessions.values());
  const hidden = below(
    all,
    all.filter((session) => session.flagged).map(({ id }) => id),
  );
  for (const session of all) session.hidden = Number(hidden.has(session.id));
  return sessions;
}

const place = (where: string) => `SELECT id, source, session, created, removed FROM steps WHERE ${where}`;

function writer(table: Database, sessions: Map<string, Seen>) {
  let { rev } = table.query<{ rev: number }, []>("SELECT rev FROM meta").get()!;
  const one = table.query<Placed, [string]>(place("id = ?1"));
  const every = table.query<Placed, [string]>(place("source = 'opencode' AND session = ?1"));
  const unnumbered = table.query<Placed, [number]>(place("rev = 0 LIMIT ?1"));
  const held = table.query<Stored, [string]>("SELECT * FROM steps WHERE id = ?1");
  const replace = table.query(insert("steps", stored));
  const mark = table.query("UPDATE steps SET rev = ?1, removed = ?2 WHERE id = ?3");
  const write = table.query(insert("sessions", facts));
  const save = (session: Seen) => void write.run(session);

  function sendable({ source, session, created }: Pick<Row, "source" | "session" | "created">) {
    if (source !== "opencode") return true;
    const owner = sessions.get(session);
    return owner?.hidden === 0 && created >= owner.since;
  }

  function next(step: Pick<Row, "source" | "session" | "created">) {
    rev += 1;
    const owner = step.source === "opencode" ? sessions.get(step.session) : undefined;
    if (owner?.first === null && sendable(step)) {
      owner.first = rev;
      save(owner);
    }
    return rev;
  }

  const number = (step: Placed, removed = step.removed) => void mark.run(next(step), removed, step.id);

  function revert(id: string) {
    const step = one.get(id);
    if (step?.removed === null) number(step, "reverted");
  }

  function put(step: Step) {
    const had = held.get(step.id);
    if (had && had.session !== step.session && !sendable(step)) {
      revert(step.id);
      return false;
    }
    const same = had?.removed === null && sent.every((name) => had[name] === step[name]);
    if (!same || had.position !== step.position || had.updated !== step.updated || had.stale)
      replace.run({ ...step, rev: same ? had.rev : next(step) });
    return true;
  }

  return {
    save,
    revert,
    put,
    hide: (session: Seen) => {
      session.rev = ++rev;
    },
    renumber: (session: Seen) => {
      for (const step of every.all(session.id)) number(step);
    },
    remove: (session: Seen) => {
      session.gone = 1;
      save(session);
      for (const step of every.all(session.id)) if (step.removed === null) number(step, "deleted");
    },
    backfill: (limit: number) => {
      const steps = unnumbered.all(limit);
      for (const step of steps) number(step);
      return steps.length;
    },
    resend: (id: string) => number(one.get(id)!),
    keep: () => void table.query("UPDATE meta SET rev = ?1").run(rev),
    close: (left: number) =>
      void table
        .query(
          `UPDATE meta SET rev = ?1, behind = ?2 + (SELECT count(*) FROM steps WHERE rev = 0)
             + (SELECT count(*) FROM steps WHERE stale AND removed IS NULL AND source = 'opencode')`,
        )
        .run(rev, left),
  };
}

export function resend(table: Database, steps: string[]) {
  const owners = table
    .query<Seen, [string]>(
      `SELECT * FROM sessions WHERE id IN
         (SELECT session FROM steps WHERE id IN (SELECT value FROM json_each(?1)))`,
    )
    .all(JSON.stringify(steps));
  const book = writer(table, new Map(owners.map((session) => [session.id, session])));
  for (const id of steps) book.resend(id);
  book.keep();
}

function became(had: Seen | undefined, now: Seen) {
  if (!had || had.hidden === null) return;
  if (had.hidden !== now.hidden) return now.hidden ? "hidden" : "shown";
  if (!now.hidden && (had.parent !== now.parent || had.since !== now.since)) return "moved";
}

export function changes(table: Database, live: Live[]) {
  const before = new Map(
    table
      .query<Seen, []>("SELECT * FROM sessions")
      .all()
      .map((session) => [session.id, session]),
  );
  const sessions = census(before, live);
  const book = writer(table, sessions);
  for (const session of sessions.values()) {
    const had = before.get(session.id);
    const change = became(had, session);
    if (change === "hidden") book.hide(session);
    if (change === "shown" && !session.gone) session.seq = unfinished;
    if (!had || facts.some((name) => had[name] !== session[name])) book.save(session);
    if (change === "shown" || change === "moved") book.renumber(session);
  }

  const ids = new Set(live.map(({ id }) => id));
  const vanished = Array.from(sessions.values()).filter(({ id, gone }) => !gone && !ids.has(id));
  return { ...book, sessions, vanished };
}
