import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { Schema } from "effect";
import { RootID } from "../drive/rpc.ts";
import type { Row } from "../publish/rpc.ts";
import { ID, Label, Move, Needs, Pending, Receipt, Release, Revision, Wait, type Snapshot } from "./rpc.ts";

const Action = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("add"), session_id: RootID, label: Label }),
  Schema.Struct({ kind: Schema.Literal("needs"), id: ID, needs: Needs }),
  Schema.Struct({ kind: Schema.Literal("wait"), id: ID, wait: Wait }),
  Schema.Struct({ kind: Schema.Literal("grant") }),
  Schema.Struct({ kind: Schema.Literal("return"), id: ID, release_id: Schema.NullOr(Receipt) }),
  Schema.Struct({ kind: Schema.Literal("withdraw"), id: ID }),
  Schema.Struct({
    kind: Schema.Literal("withdraw_hidden"),
    hidden: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  }),
]);
export const Update = Schema.toStandardJSONSchemaV1(
  Schema.toStandardSchemaV1(Schema.Struct({ revision: Revision, action: Action }), {
    parseOptions: { onExcessProperty: "error" },
  }),
);
export const Result = Schema.Struct({
  status: Schema.Literals(["saved", "stale", "invalid", "unavailable", "unauthorized", "blocked", "unverified"]),
  revision: Schema.optionalKey(Revision),
  id: Schema.optionalKey(ID),
});
export const Held = Schema.Struct({ revision: Revision, id: ID });
export const Receipts = Schema.NullOr(Schema.Array(Schema.Struct({ release_id: Receipt, session_id: RootID })));
type Result = typeof Result.Type;
type Action = typeof Action.Type;
type Operation = { move: typeof Move.Type } | { update: typeof Update.Type; caller: string; evidence?: readonly Row[] };
export type Roster = {
  coordinator?: string;
  roots: Set<string>;
  visible: Set<string>;
};

const positive = Schema.Int.check(Schema.isGreaterThan(0));
const Grant = Schema.Struct({
  ...Release.fields,
  granted_by: RootID,
  at: positive,
  place: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 63 })),
});
const Queue = Schema.Struct({
  revision: positive,
  pending: Schema.mutable(Schema.Array(Pending).check(Schema.isMaxLength(64))),
  holder: Schema.optionalKey(Grant),
});
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Queue), { onExcessProperty: "error" });
type Queue = { -readonly [K in keyof typeof Queue.Type]: (typeof Queue.Type)[K] };

function ordered({ holder, pending }: Queue) {
  if (holder && holder.place > pending.length) return false;
  const earlier = new Set(holder ? [holder.id] : []);
  for (const row of pending) {
    if (earlier.has(row.id) || new Set(row.needs).size !== row.needs.length || row.needs.some((id) => !earlier.has(id)))
      return false;
    earlier.add(row.id);
  }
  return earlier.size <= 64;
}

function activeRows(queue: Queue, roots: Set<string>) {
  const { holder, pending } = queue;
  const rows = pending.filter((row) => roots.has(row.session_id));
  const ids = new Set(rows.map((row) => row.id));
  const current = holder && roots.has(holder.session_id) ? holder : undefined;
  if (current) ids.add(current.id);
  const hidden = pending.length + Number(!!holder) - ids.size;
  const filtered: Pending[] = [];
  for (const row of rows) {
    const needs = row.needs.filter((id) => ids.has(id));
    filtered.push(needs.length === row.needs.length ? row : { ...row, needs, wait: "dependency" });
  }
  return { current, hidden, filtered };
}

function project(queue: Queue, { coordinator, roots }: Pick<Roster, "coordinator" | "roots">): Snapshot {
  const { current, hidden, filtered } = activeRows(queue, roots);
  return {
    revision: String(queue.revision),
    observed_at: new Date().toISOString(),
    complete: !hidden,
    hidden,
    ...(coordinator && { coordinator_id: coordinator }),
    ...(current && { holder: { id: current.id, session_id: current.session_id, label: current.label } }),
    pending: filtered,
    changes: [],
  };
}

function fits(queue: Queue) {
  const rows = queue.holder ? [...queue.pending, queue.holder] : queue.pending;
  const roots = new Set(rows.map((row) => row.session_id));
  const view = project(queue, { coordinator: "ses_" + "x".repeat(60), roots });
  const pending = view.pending.map((row) => ({ ...row, wait: "dependency", skipped: "dependency" }));
  return Buffer.byteLength(JSON.stringify({ ...view, pending })) + 128 <= 64 * 1024;
}

function move(queue: Queue, { id, before_id }: typeof Move.Type) {
  const rows = queue.pending;
  const from = rows.findIndex((row) => row.id === id);
  if (from < 0 || id === before_id) return false;
  const [row] = rows.splice(from, 1);
  const to = before_id === null ? rows.length : rows.findIndex((item) => item.id === before_id);
  if (to < 0 || to === from) return false;
  rows.splice(to, 0, row);
  return ordered(queue);
}

function requires(queue: Queue, index: number, needs: readonly string[]) {
  const rows = queue.pending;
  rows[index] = { ...rows[index], needs };
  const later = rows.slice(index + 1);
  const lift = new Set(needs);
  for (const row of later.toReversed()) if (lift.has(row.id)) for (const id of row.needs) lift.add(id);
  queue.pending = [
    ...rows.slice(0, index),
    ...later.filter((row) => lift.has(row.id)),
    rows[index],
    ...later.filter((row) => !lift.has(row.id)),
  ];
}

function grant(queue: Queue, caller: string): Result {
  const index = queue.pending.findIndex((row) => row.wait === "ready" && !row.needs.length);
  if (queue.holder || index < 0) return { status: "blocked" };
  const [{ id, session_id, label }] = queue.pending.splice(index, 1);
  queue.holder = { id, session_id, label, granted_by: caller, at: Date.now(), place: index };
  queue.pending = queue.pending.map(({ skipped: _, ...row }, i) =>
    i < index ? { ...row, skipped: row.wait === "ready" ? "dependency" : row.wait } : row,
  );
  return { status: "saved", id };
}

function record(db: Database, holder: typeof Grant.Type, action: Action, caller: string) {
  const receipt = action.kind === "return" ? action.release_id : null;
  const outcome = action.kind === "withdraw_hidden" ? "withdrawn" : receipt ? "landed" : "returned";
  db.query(`INSERT INTO turns (id, granted, granted_by, ended, ended_by, outcome, receipt)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(holder.id, holder.at, holder.granted_by, Date.now(), caller, outcome, receipt);
}

function landed(row: Row, at: number, roster: Roster) {
  const now = Date.now();
  return (
    row.local &&
    row.state === "landed" &&
    row.target === "~/dotfiles master (OpenCode plugins)" &&
    !row.reason &&
    !row.formID &&
    !row.blockedBy &&
    roster.visible.has(row.sessionID) &&
    row.startedAt > 0 &&
    row.startedAt <= row.updatedAt &&
    row.updatedAt > at &&
    row.updatedAt <= now &&
    now - row.updatedAt <= 7 * 86400_000
  );
}

type Edit = { db: Database; queue: Queue; roster: Roster; evidence?: readonly Row[] };
const validReceipt = Schema.is(Receipt);

function candidates({ db, queue, roster, evidence }: Edit) {
  if (!queue.holder || !evidence || evidence.length > 64) return null;
  const spent = db.query("SELECT 1 FROM turns WHERE receipt=?");
  const found = [];
  for (const [id, rows] of Map.groupBy(evidence, (row) => row.id)) {
    if (rows.length === 1 && validReceipt(id) && landed(rows[0], queue.holder.at, roster) && !spent.get(id))
      found.push({ release_id: id, session_id: rows[0].sessionID });
  }
  return found;
}

function handback(edit: Edit, action: Extract<Action, { kind: "return" }>): Result {
  const { queue } = edit;
  const { id, release_id } = action;
  if (queue.holder?.id !== id) return { status: "invalid" };
  if (!release_id) {
    const { place, session_id, label } = queue.holder;
    const dependent = queue.pending.findIndex((item) => item.needs.includes(id));
    queue.pending.splice(dependent < 0 ? place : Math.min(place, dependent), 0, {
      id,
      session_id,
      label,
      needs: [],
      wait: "unknown",
    });
  } else {
    if (!candidates(edit)?.some((item) => item.release_id === release_id)) return { status: "unverified" };
    queue.pending = queue.pending.map((item) => ({ ...item, needs: item.needs.filter((need) => need !== id) }));
  }
  delete queue.holder;
  return { status: "saved", id };
}

function recover({ queue, roster }: Edit) {
  const { current, filtered } = activeRows(queue, roster.roots);
  if (!current) delete queue.holder;
  if (current) {
    const place = queue.pending.slice(0, current.place).filter((row) => roster.roots.has(row.session_id)).length;
    queue.holder = { ...current, place };
  }
  queue.pending = filtered;
}

function change(edit: Edit, action: Action, caller: string): Result {
  const { queue, roster } = edit;
  const { pending, holder } = queue;
  if (action.kind === "add") {
    const { session_id, label } = action;
    const rows = holder ? [...pending, holder] : pending;
    if (!roster.roots.has(session_id) || rows.some((row) => row.session_id === session_id && row.label === label))
      return { status: "invalid" };
    const id = `q_${randomBytes(12).toString("base64url")}`;
    pending.push({ id, session_id, label, needs: [], wait: "unknown" });
    return { status: "saved", id };
  }
  if (action.kind === "grant") return grant(queue, caller);
  if (action.kind === "return") return handback(edit, action);
  if (action.kind === "withdraw_hidden") {
    recover(edit);
    return { status: "saved" };
  }
  const index = pending.findIndex((row) => row.id === action.id);
  if (index < 0) return { status: "invalid" };
  if (action.kind === "wait") pending[index] = { ...pending[index], wait: action.wait };
  if (action.kind === "needs") requires(queue, index, action.needs);
  if (action.kind === "withdraw") {
    if (pending.some((row) => row.needs.includes(action.id))) return { status: "blocked" };
    pending.splice(index, 1);
    if (holder && index < holder.place) queue.holder = { ...holder, place: holder.place - 1 };
  }
  return { status: "saved", id: action.id };
}

function apply(edit: Edit, op: Operation): Result {
  const { queue, roster } = edit;
  const { revision, hidden } = project(queue, roster);
  if ("move" in op) {
    if (hidden) return { status: "unavailable" };
    if (op.move.revision !== revision) return { status: "stale" };
    return { status: move(queue, op.move) ? "saved" : "invalid" };
  }
  if (!roster.coordinator || op.caller !== roster.coordinator) return { status: "unauthorized" };
  if (op.update.revision !== revision) return { status: "stale" };
  const { action } = op.update;
  if (action.kind === "withdraw_hidden" ? action.hidden !== hidden : hidden > 0) return { status: "blocked" };
  return change(edit, action, op.caller);
}

const schema = `
  CREATE TABLE priority (singleton INTEGER PRIMARY KEY CHECK (singleton=1), data TEXT NOT NULL);
  CREATE TABLE turns (id TEXT NOT NULL, granted INTEGER NOT NULL, granted_by TEXT NOT NULL,
    ended INTEGER NOT NULL, ended_by TEXT NOT NULL, outcome TEXT NOT NULL, receipt TEXT UNIQUE);
  PRAGMA user_version=1`;

function read(db: Database) {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
  if (version === 0 && !db.query("SELECT 1 FROM sqlite_schema").get()) return;
  if (version !== 1) throw new Error("Unknown release queue.");
  const saved = db.query<{ data: string }, []>("SELECT data FROM priority WHERE singleton=1").get();
  const queue = decode(saved?.data);
  if (!ordered(queue) || !fits(queue)) throw new Error("Invalid release queue.");
  return queue;
}

function access<T>(host: string, mode: "read" | "write" | "seed", run: (db: Database) => T) {
  const path = `${realpathSync(host)}.releases.db`;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid release store.");
  if (!stat && mode === "seed")
    closeSync(openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600));
  const write = mode !== "read";
  const db = new Database(path, { readonly: !write, readwrite: write });
  try {
    db.run("PRAGMA busy_timeout = 2000");
    const transaction = db.transaction(() => run(db));
    return write ? transaction.immediate() : transaction.deferred();
  } finally {
    db.close();
  }
}

export function store(host: string, roster: () => Roster) {
  function inspect<T>(projector: (edit: Edit) => T) {
    try {
      return access(host, "read", (db) => {
        const queue = read(db);
        return queue ? projector({ db, queue, roster: roster() }) : null;
      });
    } catch {
      return null;
    }
  }

  function write(op: Operation): Result {
    try {
      const seed = "update" in op && op.update.action.kind === "add" && op.update.revision === "0";
      if (seed && (!op.caller || op.caller !== roster().coordinator)) return { status: "unauthorized" };
      return access(host, seed ? "seed" : "write", (db): Result => {
        const saved = read(db);
        if (!saved && !seed) return { status: "unavailable" };
        const queue: Queue = saved ?? { revision: 0, pending: [] };
        const holder = queue.holder;
        const result = apply({ db, queue, roster: roster(), ...("update" in op && { evidence: op.evidence }) }, op);
        if (result.status !== "saved") return result;
        if ("move" in op || op.update.action.kind !== "wait") queue.revision++;
        if (!ordered(queue) || !fits(queue)) return { status: "invalid" };
        if (!saved) db.exec(schema);
        if ("update" in op && holder && !queue.holder) record(db, holder, op.update.action, op.caller);
        db.query("INSERT OR REPLACE INTO priority VALUES (1, ?)").run(JSON.stringify(queue));
        return { ...result, revision: String(queue.revision) };
      });
    } catch {
      return { status: "unavailable" };
    }
  }

  return {
    list: () => inspect(({ queue, roster: current }) => project(queue, current)),
    receipts(caller: string, input: typeof Held.Type, evidence?: readonly Row[]) {
      return inspect((edit) => {
        const { coordinator_id, revision, holder, complete } = project(edit.queue, edit.roster);
        if (
          !complete ||
          !coordinator_id ||
          caller !== coordinator_id ||
          revision !== input.revision ||
          holder?.id !== input.id
        )
          return null;
        return candidates({ ...edit, evidence });
      });
    },
    move(input: typeof Move.Type) {
      const { status } = write({ move: input });
      if (status === "saved") return { status: "moved" as const };
      if (status === "invalid" || status === "stale") return { status };
      return { status: "unavailable" as const };
    },
    update: (caller: string, update: typeof Update.Type, evidence?: readonly Row[]) =>
      write({ caller, update, evidence }),
  };
}
