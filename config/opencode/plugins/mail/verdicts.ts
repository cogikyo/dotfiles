import type { Database } from "bun:sqlite";
import { halts } from "../sessions/hold.ts";
import { screen } from "../sessions/inventory.ts";
import { type Park, parked, waitInput } from "../sessions/park.ts";
import { leads } from "../sessions/roles.ts";
import type { Case, Judge, Judged, Verdict } from "./judge.ts";
import { levels, type Mail, read, routine } from "./mail.ts";
import { recall } from "./recall.ts";
import type { Receipts } from "./receipts.ts";

const limit = 30_000;
const lease = limit + 15_000;
const pause = 5 * 60_000;
const kept = 30 * 24 * 3_600_000;
const brake = { session: 15 * 60_000, all: 60_000, most: 3 };

type Metadata = Record<string, unknown>;
type Claim = { route: Judged; mail: Mail; park?: Park; at: number; until: number };
type Waiting = { id: string; recipient: string; sender: string; route: Judged; mail: string };
export type Gate = {
  quiet(db: Database, id: string, parked: boolean): boolean;
  free(id: string): Promise<boolean>;
};

export function workWait(id: string, metadata: Metadata) {
  const park = parked(metadata);
  return (
    park?.wake.kind === "wait" &&
    park.by === id &&
    park.resume &&
    !!park.wake.timer &&
    waitInput(metadata.waitInput) &&
    !!metadata.waitInput.id
  );
}

export function shelved(id: string, metadata: Metadata) {
  if (metadata.park === undefined) return false;
  return parked(metadata)?.wake.kind === "wait" || !leads({ id, metadata, time: {} });
}

const spoken = `
  SELECT -(coalesce(max(seq),-1)+1) AS phase FROM session_message WHERE session_id=? AND type='assistant'`;

export function phase(db: Database, id: string, metadata: Metadata) {
  if (shelved(id, metadata)) return parked(metadata)?.at;
  return db.query<{ phase: number }, [string]>(spoken).get(id)!.phase;
}

export function woken({ db, host }: Receipts, id: string, at: number | undefined) {
  return (
    at !== undefined &&
    !!db.query("SELECT 1 FROM verdict WHERE host=? AND id=? AND park=? AND decision='wake'").get(host, id, at)
  );
}

const started = `
  SELECT v.woke, r.recipient, r.mail FROM verdict v JOIN receipt r ON r.host=v.host AND r.id=v.id
  WHERE v.host=? AND v.woke>? AND r.status<>'pending'`;

const ordinary = (mail?: Mail) => !!mail && routine(mail);

export function brakes({ db, host }: Receipts, now = Date.now()) {
  const recent = db
    .query<{ woke: number; recipient: string; mail: string }, [string, number]>(started)
    .all(host, now - brake.session)
    .filter(({ mail }) => ordinary(read(JSON.parse(mail))));
  const full = recent.filter(({ woke }) => woke > now - brake.all).length >= brake.most;
  const resting = new Set(recent.map(({ recipient }) => recipient));
  return (id: string, mail: Mail) => ordinary(mail) && (full || resting.has(id));
}

export const spend = ({ db, host }: Receipts, id: string, at: number) =>
  db.run("UPDATE verdict SET woke=? WHERE host=? AND id=? AND park=?", [Date.now(), host, id, at]);

const waiting = `
  SELECT id, recipient, sender, route, mail FROM receipt INDEXED BY unread
  WHERE host=? AND status NOT IN ('delivered','abandoned') AND status='pending'
    AND route NOT IN ('request','completion','notice','snooze','result')
  ORDER BY seq`;

const running = ({ db, host }: Receipts, now: number) =>
  !!db.query("SELECT 1 FROM verdict WHERE host=? AND until>0 AND until>?").get(host, now);

type Tried = { started: number; decision: string | null; retry: number | null };

function receiver(store: Database, id: string) {
  const row = store.query<{ metadata: string | null }, [string]>("SELECT metadata FROM session_v2 WHERE id=?").get(id);
  const metadata: Metadata = JSON.parse(row?.metadata ?? "{}");
  if (halts(store, { id, metadata })) return;
  const held = shelved(id, metadata);
  return {
    park: held ? parked(metadata) : undefined,
    at: phase(store, id, metadata),
    starts: !held || workWait(id, metadata),
  };
}

function unjudged(box: Receipts, store: Database, now: number) {
  const { db, host } = box;
  const resting = brakes(box, now);
  const rows = db
    .query<Waiting, [string]>(waiting)
    .all(host)
    .flatMap((row) => {
      const mail = read(JSON.parse(row.mail));
      return mail && !resting(row.recipient, mail) ? [{ ...row, mail }] : [];
    });
  const { roots, hidden } = screen(store, new Set(rows.flatMap(({ recipient, sender }) => [recipient, sender])));
  const receivers = new Map<string, ReturnType<typeof receiver>>();
  for (const { recipient } of rows)
    if (roots.has(recipient) && !receivers.has(recipient)) receivers.set(recipient, receiver(store, recipient));
  const tried = db.query<Tried, [string, string, number]>(
    "SELECT started, decision, retry FROM verdict WHERE host=? AND id=? AND park=?",
  );
  return rows
    .flatMap((row) => {
      const { park, at, starts } = receivers.get(row.recipient) ?? {};
      if (at === undefined || hidden.has(row.sender) || (starts && !routine(row.mail))) return [];
      const prior = tried.get(host, row.id, at);
      if (prior?.decision || (prior?.retry ?? 0) > now) return [];
      return [{ ...row, park, at, started: prior?.started ?? 0 }];
    })
    .toSorted((a, b) => levels.indexOf(a.mail.level) - levels.indexOf(b.mail.level) || a.started - b.started);
}

function next(box: Receipts, store: Database, quiet: Gate["quiet"], now: number) {
  const checked = new Map<string, boolean>();
  return unjudged(box, store, now).find(({ recipient, mail, park }) => {
    if (!routine(mail)) return true;
    if (!checked.has(recipient)) checked.set(recipient, quiet(store, recipient, !!park));
    return checked.get(recipient);
  });
}

function claim(box: Receipts, model: string, quiet: Gate["quiet"]): Claim | undefined {
  const { db, host } = box;
  if (running(box, Date.now()) || !db.query(waiting).get(host)) return;
  return box.atomic((store) => {
    const now = Date.now();
    if (running(box, now)) return;
    const row = next(box, store, quiet, now);
    if (!row) return;
    const { id, park, at, route } = row;
    const until = now + lease;
    db.run(
      `DELETE FROM verdict WHERE host=? AND started<=? AND NOT EXISTS (
        SELECT 1 FROM receipt r WHERE r.host=verdict.host AND r.id=verdict.id AND r.status='pending')`,
      [host, now - kept],
    );
    db.run(
      `INSERT INTO verdict(host,id,park,started,until,model) VALUES(?,?,?,?,?,?)
        ON CONFLICT(host,id,park) DO UPDATE SET started=excluded.started, until=excluded.until, model=excluded.model`,
      [host, id, at, now, until, model],
    );
    return { route, mail: box.find(id, store)!.mail, park, at, until };
  });
}

const own = "WHERE host=? AND id=? AND park=? AND until=?";
const key = ({ host }: Receipts, { mail, at, until }: Claim) => [host, mail.id, at, until] as const;

const settle = (box: Receipts, item: Claim, { decision, note }: Verdict, ms: number) =>
  box.db.run(`UPDATE verdict SET decision=?, note=?, ms=?, until=0 ${own}`, [decision, note, ms, ...key(box, item)])
    .changes === 1;

const release = (box: Receipts, item: Claim) => box.db.run(`UPDATE verdict SET until=0 ${own}`, [...key(box, item)]);

const postpone = (box: Receipts, item: Claim, error: unknown) =>
  box.db.run(`UPDATE verdict SET until=0, retry=?, error=? ${own}`, [
    Date.now() + pause,
    String(error).slice(0, 500),
    ...key(box, item),
  ]);

async function within<T>(run: (signal: AbortSignal) => Promise<T>, signal: AbortSignal) {
  const expired = Promise.withResolvers<never>();
  const abort = () => expired.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([expired.promise, run(signal)]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function scene(box: Receipts, { route, mail, park }: Claim): Case {
  return { route, mail, ...(park ? { park } : { idle: box.snapshot((store) => recall(box, store, mail.to)) }) };
}

type Run = { signal: AbortSignal; wake: (id: string) => void };

export async function assess(box: Receipts, judge: Judge, gate: Gate, { signal, wake }: Run) {
  const shut = new Set<string>();
  const unread: unknown[] = [];
  const quiet: Gate["quiet"] = (db, id, parked) => {
    if (shut.has(id)) return false;
    try {
      return gate.quiet(db, id, parked);
    } catch (error) {
      shut.add(id);
      unread.push(error);
      return false;
    }
  };
  while (!signal.aborted) {
    const item = claim(box, judge.model, quiet);
    if (!item) break;
    const { to } = item.mail;
    const start = performance.now();
    try {
      const verdict = await within(
        async (limited) =>
          !routine(item.mail) || (await gate.free(to)) ? judge.ask(scene(box, item), limited) : undefined,
        AbortSignal.any([signal, AbortSignal.timeout(limit)]),
      );
      if (!verdict) {
        shut.add(to);
        release(box, item);
        continue;
      }
      const settled = settle(box, item, verdict, Math.round(performance.now() - start));
      if (settled && verdict.decision === "wake") wake(to);
    } catch (error) {
      if (!signal.aborted) {
        postpone(box, item, error);
        throw error;
      }
      release(box, item);
    }
  }
  if (unread.length) throw unread[0];
}
