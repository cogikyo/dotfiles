import type { Database } from "bun:sqlite";
import { halts } from "../sessions/hold.ts";
import { screen } from "../sessions/inventory.ts";
import { parked, type Park, waitInput } from "../sessions/park.ts";
import type { Case, Judge, Judged, Verdict } from "./judge.ts";
import { levels, read, routine } from "./mail.ts";
import type { Receipts } from "./receipts.ts";

const limit = 30_000;
const lease = limit + 15_000;
const pause = 5 * 60_000;
const kept = 30 * 24 * 3_600_000;

type Claim = Case & { until: number };
type Waiting = { id: string; recipient: string; sender: string; route: Judged; mail: string };

export function workWait(id: string, metadata: Record<string, unknown>) {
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

export function woken({ db, host }: Receipts, id: string, park: Park | undefined) {
  return (
    !!park &&
    !!db.query("SELECT 1 FROM verdict WHERE host=? AND id=? AND park=? AND decision='wake'").get(host, id, park.at)
  );
}

const waiting = `
  SELECT id, recipient, sender, route, mail FROM receipt INDEXED BY unread
  WHERE host=? AND status NOT IN ('delivered','abandoned') AND status='pending'
    AND route NOT IN ('request','completion','notice')
  ORDER BY seq`;

const running = ({ db, host }: Receipts, now: number) =>
  !!db.query("SELECT 1 FROM verdict WHERE host=? AND until>?").get(host, now);

function next({ db, host }: Receipts, store: Database) {
  const metadata = store.query<{ metadata: string | null }, [string]>("SELECT metadata FROM session_v2 WHERE id=?");
  const parks = new Map<string, { park?: Park; short: boolean }>();
  const tried = db.query<{ started: number; decision: string | null }, [string, string, number]>(
    "SELECT started, decision FROM verdict WHERE host=? AND id=? AND park=?",
  );
  const rows = db
    .query<Waiting, [string]>(waiting)
    .all(host)
    .flatMap((row) => {
      const mail = read(JSON.parse(row.mail));
      return mail && mail.level !== "update" ? [{ ...row, mail }] : [];
    })
    .toSorted((a, b) => levels.indexOf(a.mail.level) - levels.indexOf(b.mail.level));
  const { roots, hidden } = screen(store, new Set(rows.flatMap(({ recipient, sender }) => [recipient, sender])));
  let oldest: ((typeof rows)[number] & { park: Park; started: number }) | undefined;
  for (const row of rows) {
    const { id, recipient, sender, mail } = row;
    if (!roots.has(recipient) || hidden.has(sender)) continue;
    let target = parks.get(recipient);
    if (!target) {
      const saved = JSON.parse(metadata.get(recipient)?.metadata ?? "{}");
      const stopped = halts(store, { id: recipient, metadata: saved });
      target = { park: stopped ? undefined : parked(saved), short: workWait(recipient, saved) };
      parks.set(recipient, target);
    }
    const { park, short } = target;
    if (!park || (short && !routine(mail))) continue;
    const prior = tried.get(host, id, park.at);
    if (!prior) return { ...row, park };
    if (!prior.decision && (!oldest || prior.started < oldest.started))
      oldest = { ...row, park, started: prior.started };
  }
  return oldest;
}

function claim(box: Receipts): Claim | undefined {
  const { db, host } = box;
  if (running(box, Date.now()) || !db.query(waiting).get(host)) return;
  return box.atomic((store) => {
    const now = Date.now();
    if (running(box, now)) return;
    const row = next(box, store);
    if (!row) return;
    const { id, park, route } = row;
    const until = now + lease;
    db.run(
      `DELETE FROM verdict WHERE host=? AND started<=? AND NOT EXISTS (
        SELECT 1 FROM receipt r WHERE r.host=verdict.host AND r.id=verdict.id AND r.status='pending')`,
      [host, now - kept],
    );
    db.run(
      `INSERT INTO verdict(host,id,park,started,until) VALUES(?,?,?,?,?)
        ON CONFLICT(host,id,park) DO UPDATE SET started=excluded.started, until=excluded.until`,
      [host, id, park.at, now, until],
    );
    return { park, route, until, mail: box.find(id, store)!.mail };
  });
}

const own = "WHERE host=? AND id=? AND park=? AND until=?";
const key = ({ host }: Receipts, { mail, park, until }: Claim) => [host, mail.id, park.at, until] as const;

const settle = (box: Receipts, item: Claim, { decision, note }: Verdict, ms: number) =>
  box.db.run(`UPDATE verdict SET decision=?, note=?, ms=?, until=0 ${own}`, [decision, note, ms, ...key(box, item)])
    .changes === 1;

const release = (box: Receipts, item: Claim, until: number) =>
  box.db.run(`UPDATE verdict SET until=? ${own}`, [until, ...key(box, item)]);

async function within(judge: Judge, item: Claim, signal: AbortSignal) {
  const expired = Promise.withResolvers<never>();
  const abort = () => expired.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([expired.promise, judge(item, signal)]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function assess(box: Receipts, judge: Judge, signal: AbortSignal, wake: (id: string) => void) {
  while (!signal.aborted) {
    const item = claim(box);
    if (!item) return;
    const start = performance.now();
    try {
      const verdict = await within(judge, item, AbortSignal.any([signal, AbortSignal.timeout(limit)]));
      const settled = settle(box, item, verdict, Math.round(performance.now() - start));
      if (settled && verdict.decision === "wake") wake(item.mail.to);
    } catch (error) {
      release(box, item, signal.aborted ? 0 : Date.now() + pause);
      if (!signal.aborted) throw error;
    }
  }
}
