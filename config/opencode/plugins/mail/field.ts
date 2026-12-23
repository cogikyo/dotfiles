import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { Schema, type Types } from "effect";
import { screen } from "../sessions/inventory.ts";
import { source } from "./mail.ts";
import { caps, Field, type Pair, Window } from "./rpc.ts";
import { mailbox, opened } from "./store.ts";

const day = 86_400_000;
const week = 7 * day;
const weeklyLimit = 32_768;
const batch = 256;
const unavailable = () => new Error("mail: field unavailable");
const version = (db: Database) => db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;

type Delivery = {
  id: string;
  sender: string;
  recipient: string;
  hostID: string;
  hostSeq: number;
  attempt: string;
  delivered: number;
};
type Header = Omit<Delivery, "attempt"> & { attempt: string | null };

function* receipts(db: Database, host: string, { roots, at }: Window) {
  const range = `FROM receipt INDEXED BY recent_in WHERE host=? AND recipient=? AND seq>?`;
  const boundary = db.query<{ seq: number }, [string, string, number]>(`
    SELECT seq ${range} ORDER BY seq LIMIT 1 OFFSET ${batch - 1}`);
  const page = db.query<Delivery, [string, string, number, number, number, number]>(`
    SELECT id,sender,recipient,hostID,hostSeq,attempt,delivered ${range} AND seq<=?
      AND status='delivered' AND sender<>recipient AND route<>'notice'
      AND delivered>? AND delivered<=? AND typeof(delivered)='integer' AND delivered>0
      AND id<>'' AND attempt<>'' AND mode=iif(id=hostID,'wake','step')`);
  for (const root of roots) {
    let seq = 0;
    for (;;) {
      const end = boundary.get(host, root, seq);
      yield* page.all(host, root, seq, end?.seq ?? Number.MAX_SAFE_INTEGER, at - week, at);
      if (!end) break;
      seq = end.seq;
    }
  }
}

function confirmed(db: Database, host: string, input: Window) {
  const senders = new Set(input.roots);
  const deliveries = new Map<string, Delivery>();
  for (const row of receipts(db, host, input)) {
    if (!senders.has(row.sender)) continue;
    deliveries.set(row.id, row);
    if (deliveries.size > weeklyLimit) throw unavailable();
  }
  const receipt = db.query("SELECT 1 FROM receipt WHERE host=? AND id=?");
  return { senders, deliveries, recorded: (id: string) => !!receipt.get(host, id) };
}

const matches = (item: Delivery, row: Header) =>
  item.sender === row.sender &&
  item.recipient === row.recipient &&
  item.hostID === row.hostID &&
  item.hostSeq === row.hostSeq &&
  item.delivered === row.delivered &&
  item.attempt === row.attempt;

function* headers(db: Database, { roots, at }: Window) {
  const range = `FROM session_message INDEXED BY session_message_session_time_created_id_idx
    WHERE session_id=? AND (time_created,id)>=(?,?)`;
  const boundary = db.query<{ time: number; id: string }, [string, number, string, number]>(`
    SELECT time_created AS time,id ${range} AND time_created<=?
    ORDER BY time_created,id LIMIT 1 OFFSET ${batch}`);
  const page = db.query<Header, [string, number, string, number, string, string]>(`
    SELECT id AS hostID,seq AS hostSeq,time_created AS delivered,session_id AS recipient,
      data ->> '$.metadata.id' AS id,data ->> '$.metadata.intake' AS attempt,data ->> '$.metadata.from' AS sender
    ${range} AND (time_created,id)<(?,?) AND type='synthetic' AND data ->> '$.metadata.source'=?
      AND data ->> '$.metadata.to'=session_id AND json_type(data,'$.metadata.automation') IS NULL
      AND json_type(data,'$.metadata.intake') IS NOT 'null'`);
  for (const root of roots) {
    let start = { time: at - week + 1, id: "" };
    for (;;) {
      const next = boundary.get(root, start.time, start.id, at);
      yield* page.all(root, start.time, start.id, next?.time ?? at + 1, next?.id ?? "", source);
      if (!next) break;
      start = next;
    }
  }
}

function verify(db: Database, input: Window, { senders, deliveries, recorded }: ReturnType<typeof confirmed>) {
  const { roots } = input;
  const open = screen(db).roots;
  const automated = db.query(`SELECT 1 FROM session_v2 WHERE id=? AND json_type(metadata,'$.automation') IS NOT NULL`);
  if (roots.some((id) => !open.has(id) || automated.get(id))) throw unavailable();

  const letters: Header[] = [];
  let size = deliveries.size;
  for (const row of headers(db, input)) {
    if (row.sender === row.recipient || !senders.has(row.sender)) continue;
    if (row.attempt === null) {
      if (row.id !== row.hostID || recorded(row.id)) continue;
      if (++size > weeklyLimit) throw unavailable();
    } else {
      const item = deliveries.get(row.id);
      if (!item || !matches(item, row)) continue;
    }
    letters.push(row);
  }
  return letters;
}

function evidence(db: Database, input: Window, records: ReturnType<typeof confirmed>) {
  const wal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode === "wal";
  if (wal) return db.transaction(() => verify(db, input, records))();
  const before = version(db);
  const letters = verify(db, input, records);
  if (version(db) !== before) throw unavailable();
  return letters;
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const reciprocal = (pair: Pair) => Number(pair.ab > 0 && pair.ba > 0);

function count(roots: Window["roots"], deliveries: Iterable<Header>): Field {
  const tallies = new Map<string, { pair: Types.Mutable<Pair>; dates: Map<number, number> }>();
  for (const { sender, recipient, delivered } of deliveries) {
    const ab = sender < recipient;
    const [a, b] = ab ? [sender, recipient] : [recipient, sender];
    const { pair, dates } = tallies.getOrInsertComputed(`${a}:${b}`, () => ({
      pair: { a, b, ab: 0, ba: 0, ab_at: 0, ba_at: 0, days: 0 },
      dates: new Map(),
    }));
    pair[ab ? "ab" : "ba"]++;
    const key = ab ? "ab_at" : "ba_at";
    pair[key] = Math.max(pair[key], delivered);
    const date = Math.floor(delivered / day);
    dates.set(date, (dates.get(date) ?? 0) | (ab ? 1 : 2));
  }
  const pairs = Array.from(tallies.values(), ({ pair, dates }) => ({
    ...pair,
    days: [...dates.values()].filter((mask) => mask === 3).length,
  })).toSorted(
    (x, y) =>
      reciprocal(y) - reciprocal(x) ||
      Math.max(y.ab_at, y.ba_at) - Math.max(x.ab_at, x.ba_at) ||
      order(x.a, y.a) ||
      order(x.b, y.b),
  );
  return { roots, pairs: pairs.slice(0, caps.pairs), truncated: pairs.length > caps.pairs };
}

type Read = { stop: AbortSignal; exited: Promise<number> };
declare global {
  var mailFieldReads: Map<string, Read> | undefined;
}
const active = (globalThis.mailFieldReads ??= new Map());
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Field));

export async function field(file: string, input: Window, signal: AbortSignal) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
  const prior = active.get(file);
  if (prior && !prior.stop.aborted) throw unavailable();
  if (prior) await prior.exited;
  if (stop.aborted || (active.has(file) && active.get(file) !== prior)) throw unavailable();
  try {
    const proc = Bun.spawn([process.execPath, import.meta.path, file], {
      env: { ...process.env, BUN_BE_BUN: "1" },
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "ignore",
      killSignal: "SIGKILL",
      signal: stop,
    });
    active.set(file, { stop, exited: proc.exited });
    const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    if (stop.aborted || code !== 0) throw unavailable();
    return decode(output);
  } catch {
    throw unavailable();
  } finally {
    if (active.get(file)?.stop === stop) active.delete(file);
  }
}

if (import.meta.main) {
  try {
    const input = Schema.decodeUnknownSync(Schema.fromJsonString(Window))(await Bun.stdin.text());
    if (input.at > Date.now()) throw unavailable();
    const file = realpathSync(process.argv[2]);
    const letters = opened(mailbox(file), (db) => {
      const records = confirmed(db, file, input);
      return opened(file, (host) => evidence(host, input, records));
    });
    process.stdout.write(JSON.stringify(count(input.roots, letters)));
  } catch {
    process.exitCode = 1;
  }
}
