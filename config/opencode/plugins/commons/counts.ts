import { Database } from "bun:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { mailbox } from "../mail/store.ts";
import { inspect, type Look, read, type Reading, type Stored } from "./events.ts";
import type { Snapshot } from "./rpc.ts";
import { day } from "./store.ts";
import { type Person, project } from "./topics.ts";

export type Audience = {
  visible: Map<string, Person>;
  updated: Map<string, number>;
  personal: Set<string>;
};

type Letter = { sender: string; recipient: string; directory: string; at: number };
const receipts = `
  SELECT sender,recipient,directory,mail ->> '$.sent' AS at
  FROM receipt NOT INDEXED WHERE seq BETWEEN ? AND ? AND host=? AND status<>'abandoned'
    AND sender<>recipient AND mail ->> '$.sent'>=? AND json_type(mail,'$.automation') IS NULL
    AND (mail ->> '$.topicSpace' IS NULL OR mail ->> '$.topicSpace'='personal')`;

async function letters(file: string | Reading, since: number, signal: AbortSignal) {
  if (typeof file !== "string") return sent(file.mail, file.file, since, signal);
  const path = mailbox(file);
  if (!existsSync(path)) return [];
  using db = new Database(path, { readonly: true });
  db.run("PRAGMA busy_timeout=0");
  return await sent(db, realpathSync(file), since, signal);
}

async function sent(db: Database, host: string, since: number, signal: AbortSignal) {
  const end = db.query<{ seq: number }, []>("SELECT max(seq) AS seq FROM receipt").get()!.seq;
  const query = db.query<Letter, [number, number, string, number]>(receipts);
  const rows = [];
  for (let i = 1; i <= end; i += 512) {
    signal.throwIfAborted();
    rows.push(...query.all(i, Math.min(end, i + 511), host, since));
    await Bun.sleep(0);
  }
  return rows;
}

export function recording(db: Database) {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='look'").get()) return;
  return db.query<{ start: number }, []>("SELECT start FROM recording").get()!.start;
}

async function past(file: string | Reading, since: number, signal: AbortSignal) {
  const { start, names, reads } = inspect(file, (db) => {
    const began = recording(db);
    const rows =
      began === undefined
        ? []
        : db
            .query<Look, [number]>(
              "SELECT topic,session,at,how FROM look WHERE space='personal' AND at>=? ORDER BY at,rowid",
            )
            .all(since);
    const posted = db
      .query<{ topic: string }, [number]>(
        "SELECT DISTINCT topic FROM event WHERE space='personal' AND kind='post' AND at>=?",
      )
      .all(since)
      .map(({ topic }) => topic);
    return { start: began, names: posted, reads: Map.groupBy(rows, (row) => row.topic) };
  });
  const groups = [];
  for (const name of new Set([...names, ...reads.keys()])) {
    signal.throwIfAborted();
    let events: Stored[] = [];
    const seen = reads.get(name) ?? [];
    let i = 0;
    for (const event of inspect(file, (db) => read(db, "personal", name))) {
      if (event.kind !== "close") {
        events.push(event);
        continue;
      }
      const first = i;
      while (i < seen.length && seen[i].at <= event.at) i++;
      groups.push({ events, reads: seen.slice(first, i) });
      events = [];
    }
    groups.push({ events, reads: seen.slice(i) });
    await Bun.sleep(0);
  }
  return { start, groups };
}

async function sample(file: string | Reading, now: number, signal: AbortSignal) {
  const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO("America/Los_Angeles").startOfDay();
  const week = Array.from({ length: 7 }, (_, i) => today.subtract({ days: 6 - i }));
  const since = week[0].epochMilliseconds;
  const traffic = await past(file, since, signal);
  return { now, week, ...traffic, mail: await letters(file, since, signal) };
}

function tally(data: Awaited<ReturnType<typeof sample>>, { visible, updated, personal }: Audience) {
  const { now, week, start } = data;
  const starts = week.map((date) => date.epochMilliseconds);
  const days = week.map((date) => ({
    day: date.toPlainDate().toString(),
    mail: 0,
    ...(start !== undefined && date.epochMilliseconds >= start && { boards: 0, channels: 0 }),
  }));
  const since = now - day;
  const used = new Set<string>();
  const last = {
    active: new Set<string>(),
    channels: new Set<string>(),
    boards: new Set<string>(),
    mail: new Set<string>(),
  };
  const count = (id: string, at: number, kind: "channels" | "boards" | "mail") => {
    if (!visible.has(id) || at > now) return;
    used.add(id);
    if (at >= since) {
      last[kind].add(id);
      last.active.add(id);
    }
    const row = days[starts.findLastIndex((midnight) => midnight <= at)];
    if (row && row[kind] !== undefined) row[kind]++;
  };
  for (const id of visible.keys()) if (updated.get(id)! >= since) last.active.add(id);
  const pushes = new Map<string, Set<number>>();
  for (const { events, reads } of data.groups) {
    const topic = project(events, visible);
    if (!topic) continue;
    used.add(topic.keeper.id);
    if (topic.note) used.add(topic.note.session);
    for (const row of events) if (row.kind === "post") count(row.session, row.at, "channels");
    for (const { session, at, how } of reads) {
      if (how === "push") {
        const checked = pushes.getOrInsertComputed(session, () => new Set<number>());
        if (checked.has(at)) continue;
        checked.add(at);
      }
      count(session, at, how === "channel" ? "channels" : "boards");
    }
  }
  const places = new Set<string>();
  for (const { sender, recipient, directory, at } of data.mail) {
    if (!visible.has(recipient) || !personal.has(directory)) continue;
    places.add(directory);
    used.add(recipient);
    count(sender, at, "mail");
  }
  const { active, channels, boards, mail } = last;
  const last24h = { active: active.size, channels: channels.size, boards: boards.size, mail: mail.size };
  return {
    result: { days, last24h },
    used: used.union(active),
    places,
  };
}

export function counts(file: string | Reading) {
  let data: Awaited<ReturnType<typeof sample>> | undefined;
  let cached: ReturnType<typeof tally> | undefined;
  return async (audience: Audience, now: number, signal: AbortSignal): Promise<Pick<Snapshot, "days" | "last24h">> => {
    if (!data || now - data.now >= 300_000) {
      data = await sample(file, now, signal);
      cached = undefined;
    }
    if (
      !cached ||
      [...cached.places].some((directory) => !audience.personal.has(directory)) ||
      [...cached.used].some((id) => !audience.visible.has(id))
    )
      cached = tally(data, audience);
    return cached.result;
  };
}
