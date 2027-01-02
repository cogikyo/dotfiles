import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { RootID } from "../focus/rpc.ts";
import { active, type Reading, type Stored } from "./events.ts";
import type { Snapshot } from "./rpc.ts";
import { retainPersonal } from "./snapshot.ts";
import { live, people, project } from "./topics.ts";

type Position = { delivery: number; pulse: number };
type Entry = NonNullable<Snapshot["pulse"]>["rows"][number];
type Action = Pick<Entry, "id" | "session" | "act"> & {
  at: number;
  peer: string | null;
  topic: string | null;
  life: number | null;
  space: string | null;
};
type Event = Pick<Entry, "at" | "session" | "act" | "to"> & { key: string; topic?: string; life?: number };
const valid = Schema.is(RootID);
const acts = new Set(["post", "note", "comment", "react", "vote", "subscribe", "unsubscribe", "alert"]);

export function head({ mail, commons }: Pick<Reading, "mail" | "commons">): Position {
  return {
    delivery: mail.query<{ n: number }, []>("SELECT coalesce(max(seq),0) n FROM delivery").get()!.n,
    pulse: commons.query<{ n: number }, []>("SELECT coalesce(max(id),0) n FROM pulse").get()!.n,
  };
}

function next({ mail, commons, file }: Reading, after: Position, end: Position) {
  if (after.delivery > end.delivery || after.pulse > end.pulse) return;
  if (end.delivery - after.delivery + end.pulse - after.pulse > 500) {
    const letters = mail
      .query<{ n: number }, [number]>("SELECT count(*) n FROM (SELECT 1 FROM delivery WHERE seq>? LIMIT 501)")
      .get(after.delivery)!.n;
    const actions = commons
      .query<{ n: number }, [number]>("SELECT count(*) n FROM (SELECT 1 FROM pulse WHERE id>? LIMIT 501)")
      .get(after.pulse)!.n;
    if (letters + actions > 500) return;
  }
  const letters = mail
    .query<Action, [string, number, number]>(`SELECT d.seq AS id,d.life,r.sender AS session,r.recipient AS peer,
      r.delivered AS at,'mail' AS act,r.mail ->> '$.topic' AS topic,r.mail ->> '$.topicSpace' AS space
    FROM delivery d LEFT JOIN receipt r ON d.receipt=r.seq AND r.host=? AND r.status='delivered'
    WHERE d.seq>? AND d.seq<=? ORDER BY d.seq LIMIT 200`)
    .all(file, after.delivery, end.delivery);
  const actions = commons
    .query<Action, [number, number]>(`SELECT id,life,session,peer,at,act,topic,space
    FROM pulse WHERE id>? AND id<=? ORDER BY id LIMIT 200`)
    .all(after.pulse, end.pulse);
  const position = { delivery: letters.at(-1)?.id ?? after.delivery, pulse: actions.at(-1)?.id ?? after.pulse };
  const since = Date.now() - 120_000;
  const rows = [...letters, ...actions.filter(({ act }) => acts.has(act))].filter(
    (row) => row.at >= since && valid(row.session) && (row.peer === null || valid(row.peer)),
  );
  return { rows, position };
}

function references(db: Database, rows: Action[]) {
  const topics = new Map<string, Stored[]>();
  const ids = new Set<string>();
  const members = new Set<string>();
  for (const { session, peer, space, topic, life } of rows) {
    ids.add(session);
    if (peer) ids.add(peer);
    if (space !== "personal" || !topic || !life) continue;
    members.add(session);
    if (peer) members.add(peer);
    if (topics.has(topic)) continue;
    const events = active(db, "personal", topic);
    topics.set(topic, events);
    for (const row of events) {
      if (row.kind === "keep") members.add(row.data.to);
      if (row.kind === "open" || row.kind === "note" || row.unrated || row === events[0]) members.add(row.session);
    }
  }
  return { ids: [...ids.union(members)], members, topics };
}

async function visible(view: Reading, rows: Action[], signal: AbortSignal) {
  const { ids, members, topics } = references(view.commons, rows);
  const all = people(view.host, [], ids);
  const open = new Set([...all.values()].filter((person) => !person.closed).map((person) => person.id));
  for (const id of all.keys()) if (!members.has(id)) all.delete(id);
  await retainPersonal(all, signal, "activity");
  const lives = new Map<string, number>();
  for (const [name, events] of topics) {
    const topic = project(events, all);
    if (topic && live(topic, Date.now()) && !events.some((row) => row.unrated && all.has(row.session)))
      lives.set(name, topic.life);
  }
  return { open, lives, all };
}

type Audience = Awaited<ReturnType<typeof visible>>;

function tag({ session, peer, space, topic, life }: Action, { lives, all }: Audience) {
  if (space !== "personal" || !topic || !life || lives.get(topic) !== life) return;
  if (all.has(session) && (!peer || all.has(peer))) return { topic, life };
}

function eligible(rows: Action[], audience: Audience) {
  const result: Event[] = [];
  for (const row of rows) {
    const { id, session, peer, at, act } = row;
    const mail = act === "mail";
    if (mail && (!peer || !audience.open.has(session) || !audience.open.has(peer))) continue;
    const tagged = tag(row, audience);
    if (!mail && !tagged) continue;
    result.push({
      key: `${mail ? "mail" : "pulse"}:${id}`,
      at: new Date(at).toISOString(),
      act,
      session,
      ...(mail && peer && { to: peer }),
      ...tagged,
    });
  }
  return result;
}

export async function scan(view: Reading, watch_id: string, after: Position, end: Position) {
  const batch = next(view, after, end);
  if (!batch) return { position: end, lines: [JSON.stringify({ type: "gap", watch_id, ...end })] };
  const { rows, position } = batch;
  const events = rows.length ? eligible(rows, await visible(view, rows, AbortSignal.timeout(5000))) : [];
  const lines: string[] = [];
  const frame = { type: "rows", watch_id, ...position, rows: [] as Event[] };
  const limit = 64 * 1024 - 1 - Buffer.byteLength(JSON.stringify(frame));
  let left = limit;
  for (const event of events) {
    const size = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (size > left) {
      lines.push(JSON.stringify(frame));
      frame.rows = [];
      left = limit;
    }
    frame.rows.push(event);
    left -= size;
  }
  if (frame.rows.length) lines.push(JSON.stringify(frame));
  return { position, lines };
}
