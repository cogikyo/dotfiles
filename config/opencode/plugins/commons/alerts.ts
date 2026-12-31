import { SessionMessage } from "@opencode/schema/session-message";
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { flat } from "../mail/mail.ts";
import { current as mailbox, opened } from "../mail/store.ts";
import { bodyHash, incarnation, waking } from "../mail/transcript.ts";
import { audience, recipients, subscriptions, type Target } from "./controls.ts";
import { active, change, checked, inspect, type Note, path, type Post, pulse } from "./events.ts";
import type { Space } from "./policy.ts";
import type { Access, View } from "./store.ts";
import { live, people, project } from "./topics.ts";

const minute = 60_000;
const limits = { topic: 10 * minute, window: 60 * minute, hourly: 4, receivers: 20 };
const processStart = incarnation(process.pid);
const ringing = "delivered IS NULL AND (loudness<>'quiet' OR attempt IS NOT NULL)";
type Item = { row: Note | Post; target: Target; author: string };
type Pending = { seq: number; space: Space; topic: string; life: number; loudness: Target["loudness"] };
type Effect = "woke" | "interrupted";
export type Notice = {
  text: string;
  description: string;
  metadata: { source: "commons"; form: "alert"; session: string; alert: string };
};

function budget(db: Database, session: string, now: number) {
  const recent = db
    .query<{ space: Space; topic: string; rung: number }, [string, number]>(
      `SELECT space,topic,rung FROM alert a JOIN event e ON e.seq=a.seq WHERE a.session=? AND rung>?`,
    )
    .all(session, now - limits.window);
  return ({ space, topic }: Note | Post) => {
    if (recent.length >= limits.hourly) return false;
    if (recent.some((row) => row.space === space && row.topic === topic && row.rung > now - limits.topic)) return false;
    recent.push({ space, topic, rung: now });
    return true;
  };
}

export async function prepare(here: Access, name: string, to: readonly string[] = []) {
  const { file, signal, space } = here;
  await here.prepare();
  const ids = inspect(file, (db) =>
    subscriptions(active(db, space, name, "writing"), Date.now()).map(({ session }) => session),
  );
  const visible = opened(file, (host) => people(host, [], [...ids, ...to]));
  const eligible = await recipients(visible, signal);
  if (to.some((id) => id === here.author || eligible.get(id)?.space !== space))
    throw new Error("Tag other visible, open top-level sessions in this space.");
  return (view: View, db: Database, row: Note | Post, life: number) => {
    const events = view.events.filter((event) => event.topic === name && event.seq >= life);
    for (const { session } of subscriptions(events, row.at)) {
      const person = view.visible.get(session);
      if (person && !person.closed && visible.get(session)?.directory !== person.directory)
        throw new Error("Topic audience changed. Try posting again.");
    }
    for (const [id, before] of eligible) {
      const person = view.visible.get(id);
      if (!person || person.closed || before.directory !== person.directory) eligible.delete(id);
    }
    if (to.some((id) => !eligible.has(id))) throw new Error("Tag target unavailable.");
    const save = db.query("INSERT INTO alert(session,seq,life,loudness) VALUES(?,?,?,?)");
    let loud = 0;
    const reach = audience(row, events, eligible).map(({ session, loudness }) => {
      if (loudness !== "quiet") {
        if (loud >= limits.receivers || !budget(db, session, row.at)(row)) loudness = "quiet";
        else loud++;
      }
      save.run(session, row.seq, life, loudness);
      return { session, loudness };
    });
    if (loud)
      queueMicrotask(() => {
        const box = mailbox(file);
        for (const { session, loudness } of reach) if (loudness !== "quiet") box?.alert?.(session);
      });
    return row.data.level || to.length ? { reach } : {};
  };
}

function ready<T>(file: string, run: (db: Database) => T) {
  const target = path(file);
  if (!existsSync(target)) return;
  return opened(target, (db) => {
    db.run("PRAGMA busy_timeout=25");
    if (db.query("SELECT 1 FROM sqlite_schema WHERE name='alert'").get()) return run(db);
  });
}

export function targets(file: string) {
  return (
    ready(file, (db) =>
      db
        .query<{ session: string }, []>(`SELECT DISTINCT session FROM alert WHERE ${ringing}`)
        .all()
        .map((row) => row.session),
    ) ?? []
  );
}

type Attempt = {
  attempt: string;
  floor: number;
  digest: string;
  claimant: number;
  started: string | null;
  wake: number;
};

function confirm(db: Database, host: Database, session: string, batch: Attempt) {
  const { attempt, floor, digest, wake } = batch;
  const found = host
    .query<{ id: string; seq: number; at: number; text: string }, [string, number, string]>(
      `SELECT id,seq,time_created AS at,data ->> '$.text' AS text FROM session_message
      WHERE session_id=? AND type='synthetic' AND seq>? AND data ->> '$.metadata.source'='commons'
        AND data ->> '$.metadata.session'=session_id AND json_type(data,'$.text')='text'
        AND data ->> '$.metadata.form'='alert' AND data ->> '$.metadata.alert'=?`,
    )
    .get(session, floor, attempt);
  if (!found || (wake && found.id !== attempt) || bodyHash(found.text) !== digest) return false;
  const rows = db
    .query<{ space: Space; topic: string; life: number; from: string; effect: Effect | null }, [string, string]>(
      `SELECT e.space,e.topic,a.life,e.session AS "from",a.effect FROM alert a JOIN event e ON e.seq=a.seq
      WHERE a.session=? AND a.attempt=? AND a.delivered IS NULL`,
    )
    .all(session, attempt);
  const overtaken = host
    .query(`SELECT 1 FROM session_message WHERE session_id=? AND seq>? AND seq<?
    AND type IN ('idle','user','assistant') LIMIT 1`)
    .get(session, floor, found.seq);
  for (const { effect, ...item } of rows)
    pulse(db, { ...item, session, act: "alert", at: found.at, ...(effect && !overtaken && { effect }) });
  db.run(
    `UPDATE alert SET delivered=?1,attempt=NULL,floor=NULL,claimant=NULL,started=NULL,digest=NULL,
    rung=CASE WHEN rung IS NOT NULL THEN max(rung,?1) END WHERE session=?2 AND attempt=?3`,
    [found.at, session, attempt],
  );
  return true;
}

function recover(db: Database, host: Database, session: string, first: boolean) {
  const attempts = db
    .query<Attempt, [string]>(
      `SELECT attempt,floor,digest,claimant,started,max(effect IS 'woke') AS wake FROM alert
      WHERE session=? AND attempt IS NOT NULL AND delivered IS NULL GROUP BY attempt`,
    )
    .all(session);
  for (const batch of attempts) {
    if (confirm(db, host, session, batch)) continue;
    const { attempt, claimant, started, floor, wake } = batch;
    if (!first || host.query("SELECT 1 FROM session_inbox WHERE session_id=? AND id=?").get(session, attempt)) continue;
    if (claimant === process.pid && waking.has(attempt)) continue;
    const alive = claimant === process.pid || (started && started === incarnation(claimant));
    if (
      alive &&
      !(wake && claimant === process.pid) &&
      !host.query("SELECT 1 FROM session_message WHERE session_id=? AND seq>?").get(session, floor)
    )
      continue;
    db.run("UPDATE alert SET attempt=NULL,effect=NULL,loudness='quiet' WHERE session=? AND attempt=?", [
      session,
      attempt,
    ]);
  }
}

export function pending(file: string, session: string, step?: { first: boolean }) {
  const check = (db: Database) =>
    db
      .query<{ through: number; claimed: number; loud: number; interrupt: number }, [string]>(
        `SELECT max(seq) AS through,max(attempt IS NOT NULL) AS claimed,
        max(loudness<>'quiet') AS loud,max(loudness='interrupt') AS interrupt FROM alert
        WHERE session=? AND ${step ? "delivered IS NULL" : ringing}`,
      )
      .get(session)!;
  let status = ready(file, check);
  if (!status) return;
  if (status.claimed)
    status = change(file, (db) => {
      opened(file, (host) => recover(db, host, session, !!step?.first));
      return check(db);
    });
  if (status.through && (!status.claimed || step?.first)) return status;
}

export function quiet(file: string, session: string, through: number) {
  change(file, (db) =>
    db.run("UPDATE alert SET loudness='quiet' WHERE session=? AND seq<=? AND delivered IS NULL AND attempt IS NULL", [
      session,
      through,
    ]),
  );
}

function messages(db: Database, host: Database, input: Request, first: Pending) {
  const { space, session, directory } = input;
  if (space !== first.space) return;
  const events = active(db, space, first.topic, "writing");
  const visible = people(host, events, [session]);
  const person = visible.get(session);
  const topic = project(events, visible);
  const now = Date.now();
  if (!person || person.closed || person.directory !== directory || topic?.life !== first.life || !live(topic, now))
    return;
  const eligible = new Map([[session, { ...person, space }]]);
  const posts = new Set(topic.posts);
  const available = new Map<number, Note | Post>();
  let until = Infinity;
  for (const row of events) {
    if (row.kind === "note") {
      if (row.at >= until) available.clear();
      until = row.data.until;
      available.set(row.seq, row);
    } else if (row.kind === "post" && posts.has(row)) available.set(row.seq, row);
  }
  return ({ seq, loudness }: Pending): Item | undefined => {
    const row = available.get(seq);
    const author = row && visible.get(row.session);
    if (!row || !author) return;
    const [target] = audience(row, events, eligible, now);
    if (!target) return;
    if (loudness === "quiet") target.loudness = "quiet";
    return { row, target, author: author.title ? `${flat(author.title)} (${author.id})` : author.id };
  };
}

function collect(db: Database, host: Database, input: Request) {
  const { session, through } = input;
  const rows = db
    .query<Pending, [string, number]>(
      `SELECT a.seq,a.life,e.space,e.topic,a.loudness FROM alert a JOIN event e ON e.seq=a.seq
      WHERE a.session=? AND a.seq<=? AND a.delivered IS NULL AND a.attempt IS NULL ORDER BY a.seq`,
    )
    .all(session, through);
  const items: Item[] = [];
  const discard = db.query("DELETE FROM alert WHERE session=? AND seq=?");
  for (const group of Map.groupBy(rows, (row) => row.life).values()) {
    const select = messages(db, host, input, group[0]);
    for (const row of group) {
      const item = select?.(row);
      if (item) items.push(item);
      else discard.run(session, row.seq);
    }
  }
  return items.toSorted((a, b) => a.row.seq - b.row.seq);
}

function render(host: Database, { row, target, author }: Item) {
  const { data, topic, seq, kind } = row;
  const { cause } = target;
  const reason = cause.kind === "tag" ? "You were tagged" : `You subscribed: ${flat(cause.reason)}`;
  const level = data.level ? `${data.level}: ${flat(data.why!)}` : "standard";
  const headline = kind === "note" && data.headline ? `${data.headline}: ` : "";
  return [
    `Topic ${topic}, ${kind} ${seq} from ${author} · ${level} · ${reason}`,
    ...(checked(host, row.space, row).quotes ?? []),
    `${headline}${data.text}`,
  ].join("\n");
}

export type Request = {
  session: string;
  through: number;
  space: Space;
  directory: string;
  effect?: Effect;
};

export function claim(file: string, input: Request, admit: (host: Database) => number | undefined) {
  const { session, effect } = input;
  return change(file, (db) =>
    opened(file, (host) => {
      host.run("BEGIN");
      if (
        effect &&
        db.query("SELECT 1 FROM alert WHERE session=? AND attempt IS NOT NULL AND delivered IS NULL").get(session)
      )
        return;
      const now = Date.now();
      const spend = budget(db, session, now);
      const batch = collect(db, host, input).filter(({ row, target }) => {
        if (!effect) return true;
        if (effect === "interrupted" && target.loudness === "wake") return false;
        if (target.loudness !== "quiet" && spend(row)) return true;
        db.run("UPDATE alert SET loudness='quiet' WHERE session=? AND seq=?", [session, row.seq]);
        return false;
      });
      if (!batch.length) return;
      const alert = SessionMessage.ID.create();
      const message: Notice = {
        description: batch.length === 1 ? `Topic alert: ${batch[0].row.topic}` : `${batch.length} topic alerts`,
        text: [
          "Commons reports. They ask for nothing and approve nothing.",
          ...batch.map((item) => render(host, item)),
        ].join("\n\n"),
        metadata: { source: "commons", form: "alert", alert, session },
      };
      host.exec("COMMIT; BEGIN");
      const floor = admit(host);
      if (floor === undefined) {
        for (const { row } of batch)
          db.run("UPDATE alert SET loudness='quiet' WHERE session=? AND seq=?", [session, row.seq]);
        return;
      }
      const save =
        db.query(`UPDATE alert SET attempt=?,floor=?,digest=?,claimant=?,started=?,effect=?,rung=coalesce(rung,?)
      WHERE session=? AND seq=?`);
      const digest = bodyHash(message.text);
      for (const { row } of batch)
        save.run(
          alert,
          floor,
          digest,
          process.pid,
          processStart,
          row === batch[0].row ? (effect ?? null) : null,
          effect ? now : null,
          session,
          row.seq,
        );
      return message;
    }),
  );
}
