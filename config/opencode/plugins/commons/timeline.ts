import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { existsSync, realpathSync } from "node:fs";
import { RootID } from "../focus/rpc.ts";
import { mailbox, opened } from "../mail/store.ts";
import { Event, parsed, type Reading, type Stored } from "./events.ts";
import { label, Name, Space } from "./policy.ts";
import { people, tagged, type Topic } from "./topics.ts";

const Version = Schema.Struct({
  topic: Name,
  note: Schema.Int,
  post: Schema.Int,
  join: Schema.Int,
  member: Schema.Int,
});
export type Version = typeof Version.Type;
const Form = Schema.Literals(["note", "line", "digest"]);
export const digestLimit = 3;
export const Heard = Schema.Struct({ form: Form, at: Schema.Int, current: Schema.Boolean });
const Notice = Schema.Struct({
  ...Version.fields,
  source: Schema.Literal("commons"),
  space: Space,
  session: RootID,
  form: Form,
  more: Schema.optionalKey(Schema.Array(Version)),
});
export type Notice = typeof Notice.Type;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Notice));

const base = { space: Space, topic: Name, session: RootID, at: Schema.Int };
const Evidence = Schema.Struct({
  ...base,
  kind: Schema.Literals(["handed", "seen"]),
  data: Schema.Struct({ message: Schema.String, note: Schema.Int, post: Schema.Int, form: Form }),
});
const Letter = Schema.Struct({
  id: Schema.String,
  from: RootID,
  to: RootID,
  subject: Schema.String,
  sent: Schema.Int,
  delivered: Schema.NullOr(Schema.Int),
});
type Letter = typeof Letter.Type;
export const Entry = Schema.Union([
  Event,
  Evidence,
  Schema.Struct({ ...base, kind: Schema.Literal("letter"), data: Letter }),
]);
export type Entry = typeof Entry.Type;

const metadata = `iif(json_valid(m.data),m.data -> '$.metadata',NULL) AS metadata`;
const messages = `FROM session_message m WHERE m.session_id=? AND m.type='synthetic' AND instr(m.data,'"commons"')
  AND (NOT json_valid(m.data) OR (m.data ->> '$.metadata.source'='commons' AND m.data ->> '$.metadata.form' IS NOT 'alert'))`;
const handed = `SELECT m.id,m.time_created AS at,${metadata},
  (SELECT a.data ->> '$.time.completed' FROM session_message a
   WHERE a.session_id=m.session_id AND a.type='assistant' AND a.seq>m.seq
     AND a.data ->> '$.time.completed' IS NOT NULL AND a.data ->> '$.error' IS NULL
   ORDER BY a.seq LIMIT 1) AS seen ${messages}`;
type Trace = { id: string; at: number; metadata: string; seen: number | null };

function marker(row: Pick<Trace, "id" | "metadata">, session: string, space: Space) {
  const item = parsed(`news marker ${row.id}`, () => decode(row.metadata));
  return item?.session === session && item.space === space ? item : undefined;
}

export function last(host: Database, id: string, space: Space) {
  const marks = new Map<string, Version>();
  const query = host.query<Pick<Trace, "id" | "metadata">, [string]>(
    `SELECT m.id,${metadata} ${messages} ORDER BY m.seq`,
  );
  for (const row of query.iterate(id)) {
    const first = marker(row, id, space);
    if (!first) continue;
    for (const item of [first, ...(first.more ?? [])]) marks.set(item.topic, item);
  }
  return marks;
}

export function* traces(
  host: Database,
  space: Space,
  topic: string,
  ids: Iterable<string>,
  range = [-1, Number.MAX_SAFE_INTEGER],
  order: "ASC" | "DESC" = "ASC",
) {
  const query = host.query<Trace, [string, number, number]>(
    `${handed} AND likely(m.seq>?) AND m.seq<=? ORDER BY m.seq ${order}`,
  );
  for (const session of ids) {
    for (const row of query.iterate(session, range[0], range[1])) {
      const first = marker(row, session, space);
      if (!first) continue;
      const item =
        first.topic === topic ? first : first.more?.slice(0, digestLimit - 1).find((part) => part.topic === topic);
      if (item) yield { session, item, form: first.form, ...row };
    }
  }
}

export function heard(host: Database, space: Space, topic: Topic) {
  const latest = new Map<string, typeof Heard.Type>();
  for (const [id, join] of topic.members) {
    for (const { item, form, at, seen } of traces(host, space, topic.name, [id], undefined, "DESC")) {
      if (seen === null || item.join !== join) continue;
      latest.set(id, { form, at, current: topic.major !== undefined && item.note >= topic.major });
      break;
    }
  }
  return latest;
}

export function receipts(
  file: string | Reading,
  space: Space,
  topic: string,
  { since, timeout }: { since: number; timeout: number },
) {
  function get(db: Database, host: string) {
    return db
      .query<Letter & { origin: string; directory: string; automation: number }, [string, string, string, number]>(`
    SELECT id,origin,directory,json_type(mail,'$.automation') IS NOT NULL AS automation,
      sender AS "from",recipient AS "to",mail ->> '$.subject' AS subject,mail ->> '$.sent' AS sent,
      CASE WHEN status='delivered' THEN delivered END AS delivered
    FROM receipt WHERE host=? AND mail ->> '$.topicSpace'=? AND mail ->> '$.topic'=? AND mail ->> '$.sent'>=?
      AND status<>'abandoned' ORDER BY seq`)
      .all(host, space, topic, since)
      .filter(({ subject }) => label(subject) !== null);
  }
  if (typeof file !== "string") return get(file.mail, file.file);
  const path = mailbox(file);
  if (!existsSync(path)) return [];
  return opened(path, (db) => {
    db.run(`PRAGMA busy_timeout=${timeout}`);
    return get(db, realpathSync(file));
  });
}

export function letters(file: string, space: Space, topic: string, since = 0) {
  return receipts(file, space, topic, { since, timeout: 2000 }).map(
    ({ origin, directory, automation, ...data }) => data,
  );
}

const publish = Schema.decodeUnknownSync(Event);

export function timeline(file: string, space: Space, topic: string, events: Stored[]) {
  const mail = letters(file, space, topic);
  return opened(file, (host) => {
    host.run("BEGIN");
    const visible = people(
      host,
      events,
      mail.flatMap(({ from, to }) => [from, to]),
    );
    const rows: Entry[] = [];
    for (const event of events) {
      if (!visible.has(event.session) || (event.kind === "keep" && !visible.has(event.data.to))) continue;
      if (event.kind === "post" && event.data.to) {
        const { to, ...data } = event.data;
        rows.push(publish({ ...event, data: { ...data, ...tagged(to, visible) } }));
      } else rows.push(publish(event));
    }
    for (const data of mail) {
      if (visible.has(data.from) && visible.has(data.to))
        rows.push({ space, topic, kind: "letter", session: data.from, at: data.sent, data });
    }
    for (const { session, id, item, at, seen: completed, form } of traces(host, space, topic, visible.keys())) {
      const data = { message: id, note: item.note, post: item.post, form };
      rows.push({ space, topic, session, kind: "handed", at, data });
      if (completed !== null) rows.push({ space, topic, session, kind: "seen", at: completed, data });
    }
    return rows.toReversed().toSorted((a, b) => b.at - a.at);
  });
}
