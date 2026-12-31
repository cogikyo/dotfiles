import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { flat } from "../mail/mail.ts";
import { opened } from "../mail/store.ts";
import { screen } from "../sessions/inventory.ts";
import { type Park, parked } from "../sessions/park.ts";
import { prose } from "../sessions/park-detail.ts";
import { type Assignment, recover } from "../sessions/roles.ts";
import { participates, type Note, type Post, type Stored } from "./events.ts";
import { classify, type Kind, label, type Space } from "./policy.ts";

export type Person = {
  id: string;
  title: string | null;
  closed: boolean;
  directory: string;
  role?: Assignment;
  block?: ReturnType<typeof waitingOn>;
};

function waitingOn(park?: Park) {
  if (!park) return;
  const { topic, wake } = park;
  const peer = wake.kind === "blocked" ? wake : undefined;
  if (!peer && !topic) return;
  const condition = label(peer?.condition ? flat(peer.condition) : topic ? prose(park, park.why) : null);
  return { topic, on: peer?.on, since: park.at, ...(condition && { condition }) };
}

export function people(db: Database, events: readonly Stored[], extra: string[] = []) {
  const ids = new Set(extra);
  for (const event of events) {
    ids.add(event.session);
    if (event.kind === "keep") ids.add(event.data.to);
    if (event.kind === "post" && event.data.to) for (const id of event.data.to) ids.add(id);
  }
  const { hidden, roots } = screen(db, ids);
  type Row = { id: string; title: string | null; directory: string; metadata: string | null };
  const rows = db
    .query<Row, [string]>(`SELECT id,title,directory,
    json_object('sessionRole',metadata -> '$.sessionRole','park',metadata -> '$.park') AS metadata
    FROM session_v2 WHERE parent_id IS NULL AND id NOT GLOB 'ses_aut_*' AND json_type(metadata,'$.automation') IS NULL
      AND id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...ids].filter((id) => !hidden.has(id))));
  const visible = new Map<string, Person>();
  for (const { id, title, directory, metadata: raw } of rows) {
    const closed = !roots.has(id);
    const metadata = raw && !closed ? JSON.parse(raw) : undefined;
    visible.set(id, {
      id,
      title: label(title),
      directory,
      closed,
      role: recover({ id, metadata }),
      block: waitingOn(parked(metadata)),
    });
  }
  return visible;
}

export type Topic = {
  name: string;
  life: number;
  kind: typeof Kind.Type;
  at: number;
  tagline?: string;
  keeper: Person;
  note?: Note;
  major?: number;
  posts: Post[];
  members: Map<string, number>;
};

export const opening = (rows: readonly Stored[]) => rows.findLast((row) => row.kind === "open") ?? rows[0];

export function tagged(to: Post["data"]["to"], visible: ReadonlyMap<string, Person>) {
  const targets = to?.filter((id) => visible.has(id));
  return targets?.length ? { to: targets } : {};
}

function activity(rows: Stored[], visible: Map<string, Person>) {
  const members = new Map<string, number>();
  const posts = new Map<number, Post>();
  let major: number | undefined;
  for (const row of rows) {
    if (row.kind === "remove") {
      posts.delete(row.data.seq);
      continue;
    }
    if (!participates(row.kind)) continue;
    const id = row.kind === "keep" ? row.data.to : row.session;
    const person = visible.get(id);
    if (!person) continue;
    if (row.kind === "note" && (!row.data.minor || major === undefined)) major = row.seq;
    if (row.kind === "post") posts.set(row.seq, row);
    if (row.kind === "leave") members.delete(id);
    else if (!person.closed) members.getOrInsert(id, row.seq);
  }
  return { major, members, posts: [...posts.values()].toReversed() };
}

export function project(rows: Stored[], visible: Map<string, Person>): Topic | undefined {
  if (!rows.length) return;
  const first = opening(rows);
  const open = first.kind === "open" ? first : undefined;
  const note = rows.findLast((row) => row.kind === "note");
  const keep = rows.findLast((row) => row.kind === "keep");
  const keeper = visible.get(keep?.data.to ?? (open ?? note ?? rows[0]).session);
  if (!keeper || (note && !visible.has(note.session))) return;
  const participation = activity(rows, visible);
  const details = open && visible.has(open.session) ? open.data : undefined;
  return {
    name: rows[0].topic,
    life: first.seq,
    kind: details?.kind ?? (!note && participation.posts.length ? "channel" : "board"),
    at: note?.at ?? participation.posts[0]?.at ?? rows[0].at,
    tagline: details?.tagline,
    keeper,
    note,
    ...participation,
  };
}

export function projectAll(events: Stored[], visible: Map<string, Person>) {
  const topics = new Map<string, Topic>();
  for (const [name, rows] of Map.groupBy(events, (row) => row.topic)) {
    const topic = project(rows, visible);
    if (topic) topics.set(name, topic);
  }
  return topics;
}

export function live(topic: Topic, now: number) {
  return !topic.note || topic.note.data.until > now;
}

export function canRank(space: Space, name: string, kind: Topic["kind"], keeper: Person) {
  return (
    space === "personal" &&
    name === "urgent" &&
    kind === "channel" &&
    !keeper.closed &&
    keeper.role?.role === "coordinator"
  );
}

export function ranking(topic: Topic, rows: Stored[], visible: Map<string, Person>, now: number) {
  const { name, kind, note } = topic;
  if (!note?.data.rank || !live(topic, now) || note.session !== topic.keeper.id) return;
  if (rows.some((row) => row.topic === name && row.kind === "keep" && row.seq > note.seq)) return;
  const present = (id: string) => {
    const person = visible.get(id);
    return person && !person.closed && existsSync(person.directory) ? person : undefined;
  };
  const keeper = present(note.session);
  if (!keeper || !canRank(note.space, name, kind, keeper)) return;
  const rank = note.data.rank.filter(present);
  return rank.length ? rank : undefined;
}

export const member = ({ id, title }: Person) => ({ id, title });

export async function parks(
  { file, signal, space }: { file: string; signal: AbortSignal; space: Space },
  visible: Map<string, Person>,
) {
  const extra = opened(file, (db) => {
    const ids = db
      .query<{ id: string }, []>(`SELECT id FROM session_v2
      WHERE parent_id IS NULL AND time_archived IS NULL AND json_valid(metadata)
        AND metadata ->> '$.park.topic' IS NOT NULL`)
      .all()
      .flatMap(({ id }) => (visible.has(id) ? [] : [id]));
    return ids.length ? people(db, [], ids).values() : [];
  });
  const waiting = [...visible.values(), ...extra].flatMap((person) =>
    person.block ? [{ person, block: person.block }] : [],
  );
  const blocks = new Map<string, { topic?: string; row: Waiting }>();
  if (!waiting.length) return blocks;
  const peers = opened(file, (db) =>
    people(
      db,
      [],
      waiting.flatMap(({ block }) => block.on ?? []),
    ),
  );
  const places = new Map<string, Promise<boolean>>();
  const same = ({ directory }: Person) =>
    places.getOrInsertComputed(directory, () =>
      classify(directory, signal).then(
        (area) => area === space,
        () => false,
      ),
    );
  await Promise.all(
    waiting.map(async ({ person, block: { topic, on, since, ...details } }) => {
      if (!(await same(person))) return;
      const peer = on && peers.get(on);
      const row: Waiting = { ...member(person), ...details };
      if (peer && (await same(peer))) row.on = peer.id;
      if (topic || row.on) blocks.set(person.id, { topic, row });
    }),
  );
  return blocks;
}

type Waiting = ReturnType<typeof member> & { on?: string; condition?: string; since?: number };

export function blocked(visible: Map<string, Person>, topic: Topic, blocks: Awaited<ReturnType<typeof parks>>) {
  const waiting: Waiting[] = [];
  for (const park of blocks.values()) if (park.topic === topic.name) waiting.push(park.row);
  for (const [id, since] of topic.members) {
    const park = blocks.get(id);
    if (park?.topic === topic.name) continue;
    const on = park?.row.on;
    if (park && !park.topic && on && (on === topic.keeper.id || topic.members.has(on))) {
      waiting.push(park.row);
      continue;
    }
    const last = topic.posts.find((row) => row.session === id && row.seq >= since && row.data.state);
    if (last?.data.state === "blocked") waiting.push({ ...member(visible.get(id)!), condition: last.data.text });
  }
  return waiting;
}
