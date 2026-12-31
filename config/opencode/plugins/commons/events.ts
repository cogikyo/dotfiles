import type { Plugin } from "@opencode/plugin";
import { Database } from "bun:sqlite";
import { Effect, Option, Schema } from "effect";
import { closeSync, existsSync, openSync, realpathSync, statSync } from "node:fs";
import { RootID } from "../focus/rpc.ts";
import { checkedQuotes } from "../mail/quotes.ts";
import { opened } from "../mail/store.ts";
import { Kind, line, Name, Repo, Scope, Space, text } from "./policy.ts";

export const Tagline = line(160);
export const Headline = line(160);
export const Distinct = text(300);
export const fields = { text: text(1000), source: text(300), sooner: Schema.optionalKey(text(200)) };
export const draft = { text: text(1000), state: Schema.optionalKey(Schema.Literals(["done", "blocked"])) };
export const ID = Schema.String.check(Schema.isUUID(4));
export const Quotes = Schema.optionalKey(Schema.Array(Schema.String));
export const Rank = Schema.optionalKey(Schema.Array(RootID).check(Schema.isBetweenLength(1, 3), Schema.isUnique()));

export function checked(host: Database, space: Space, row: Note | Post) {
  const content =
    row.kind === "note" ? `${row.data.headline ?? ""}\n${row.data.text}\n${row.data.source}` : row.data.text;
  const quotes = checkedQuotes(host, content, space);
  return quotes.length ? { quotes } : {};
}

const base = { seq: Schema.Int, space: Space, topic: Name, at: Schema.Int, session: RootID };
function event<const K extends string, D extends Schema.Top>(kind: K, data: D) {
  return Schema.Struct({ ...base, kind: Schema.Literal(kind), data });
}

function events<R extends Schema.Struct.Fields>(scope: R) {
  return Schema.Union([
    event(
      "open",
      Schema.Struct({ kind: Schema.optionalKey(Kind), tagline: Tagline, distinct: Schema.optionalKey(Distinct) }),
    ),
    event(
      "note",
      Schema.Struct({
        ...fields,
        headline: Schema.optionalKey(Headline),
        until: Schema.Int,
        ...scope,
        minor: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    event("post", Schema.Struct({ ...draft, id: Schema.optionalKey(ID) })),
    event("remove", Schema.Struct({ seq: Schema.Int })),
    event("keep", Schema.Struct({ to: RootID })),
    event(
      "join",
      Schema.Struct({ why: Schema.Literals(["mail", "park", "self", "post"]), ref: Schema.optionalKey(Schema.String) }),
    ),
    event("leave", Schema.Struct({ why: Schema.Literals(["self", "closed"]) })),
    event("close", Schema.Struct({ why: Schema.optionalKey(Schema.Literal("expired")) })),
  ]);
}

const Stored = events({
  repos: Schema.Array(Scope),
  rank: Rank.pipe(Schema.catchDecoding(() => Effect.succeed(Option.none()))),
});
export const Event = events({ repos: Schema.Array(Repo) });
export type Event = typeof Event.Type;
export type Stored = typeof Stored.Type;
export type Note = Extract<Stored, { kind: "note" }>;
export type Post = Extract<Stored, { kind: "post" }>;
type Proposed = { [K in Stored["kind"]]: Omit<Extract<Stored, { kind: K }>, "seq"> }[Stored["kind"]];
export const How = Schema.Literals(["board", "channel", "push"]);
export type Look = { topic: string; session: string; at: number; how: typeof How.Type };

const participant = `iif(kind='keep' AND json_valid(data), data ->> '$.to', session)`;
const membership = `kind NOT IN ('close','remove')`;
const schema = `
  CREATE TABLE IF NOT EXISTS event(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, topic TEXT NOT NULL, at INTEGER NOT NULL,
    kind TEXT NOT NULL, session TEXT NOT NULL, data JSON NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_topic ON event(space,topic);
  CREATE INDEX IF NOT EXISTS by_kind ON event(space,topic,kind);
  CREATE INDEX IF NOT EXISTS by_member ON event(${participant},space,topic) WHERE ${membership};
  CREATE INDEX IF NOT EXISTS by_end ON event(data ->> '$.until') WHERE kind='note' AND json_valid(data);
  CREATE TABLE IF NOT EXISTS look(
    space TEXT NOT NULL, topic TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL, how TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_look ON look(space,topic,at);
  CREATE TABLE IF NOT EXISTS recording(start INTEGER NOT NULL);
  INSERT INTO recording SELECT unixepoch('subsec')*1000 WHERE NOT EXISTS (SELECT 1 FROM recording);
`;

export const path = (file: string) => `${realpathSync(file)}.commons.db`;
const written = new WeakSet<Database>();

export function append(db: Database, row: Proposed) {
  const { space, topic, at, kind, session, data } = row;
  const result = db
    .query("INSERT INTO event(space,topic,at,kind,session,data) VALUES(?,?,?,?,?,?)")
    .run(space, topic, at, kind, session, JSON.stringify(data));
  written.add(db);
  return Number(result.lastInsertRowid);
}

const logged = new Set<string>();
export type Fail = (where: string, error: unknown) => void;
export function warn(where: string, error: unknown, fail?: Fail) {
  const cause = fail && error instanceof Error ? `${where} (${error.message})` : where;
  if (logged.has(cause)) return;
  logged.add(cause);
  if (fail) fail(cause, error);
  else console.error(`commons: skipping malformed ${where}`);
}

export function parsed<T>(where: string, parse: () => T) {
  try {
    return parse();
  } catch (error) {
    warn(where, error);
  }
}

const named = "SELECT * FROM event WHERE space=? AND topic=? ORDER BY seq";
const decode = Schema.decodeUnknownSync(Stored);
type Row = Omit<Stored, "data"> & { data: string };
const unpack = (row: Row) => parsed(`event ${row.seq}`, () => decode({ ...row, data: JSON.parse(row.data) }));

export function read(db: Database, space: Space, topic: string) {
  return db
    .query<Row, [string, string]>(named)
    .all(space, topic)
    .flatMap((row) => unpack(row) ?? []);
}

export function active(db: Database, space: Space, topic?: string): Stored[] {
  if (topic === undefined)
    return db
      .query<{ topic: string }, [string]>("SELECT DISTINCT topic FROM event WHERE space=?")
      .all(space)
      .flatMap((row) => active(db, space, row.topic));
  const rows = [];
  for (const row of db.query<Row, [string, string]>(`${named} DESC`).iterate(space, topic)) {
    if (row.kind === "close") break;
    const entry = unpack(row);
    if (entry) rows.push(entry);
  }
  return rows.toReversed();
}

export function memberships(db: Database, id: string) {
  const topics = db.query<{ space: Space; topic: string }, [string]>(
    `SELECT DISTINCT space,topic FROM event WHERE ${participant}=? AND ${membership}`,
  );
  return topics.all(id).flatMap(({ space, topic }) => {
    const rows = active(db, space, topic);
    const last = rows.findLast(
      (row) => row.kind !== "remove" && (row.kind === "keep" ? row.data.to : row.session) === id,
    );
    return last && last.kind !== "leave" ? [{ space, topic, rows }] : [];
  });
}

export function inspect<T>(file: string, run: (db: Database) => T) {
  return opened(path(file), (db) => {
    db.run("PRAGMA busy_timeout = 0");
    return db.transaction(() => run(db))();
  });
}

const stamp = { author: RootID, at: Schema.Int };
const note = Schema.decodeUnknownSync(
  Schema.Struct({ ...stamp, ...fields, name: Name, until: Schema.Int, repos: Schema.Array(Scope) }),
);
const post = Schema.decodeUnknownSync(Schema.Struct({ ...stamp, topic: Name, id: ID, text: draft.text }));

async function legacy(storage: Plugin.Context["storage"], space: Space) {
  const load = async <T>(key: string, check: (value: unknown) => T) => {
    const rows = await storage.get(key);
    if (rows === undefined) return [];
    if (!Array.isArray(rows)) {
      warn(key, rows);
      return [];
    }
    return rows.flatMap((row, i) => parsed(`${key}[${i}]`, () => check(row)) ?? []);
  };
  const [notes, posts] = await Promise.all([load(`board/${space}`, note), load(`channel/${space}`, post)]);
  const rows: Proposed[] = [];
  for (const { author: session, at, name: topic, ...data } of notes)
    rows.push({ space, topic, session, at, kind: "note", data });
  for (const { author: session, at, topic, ...data } of posts)
    rows.push({ space, topic, session, at, kind: "post", data });
  return rows;
}

type Emit = () => Promise<void>;
declare global {
  var commonsListeners: Map<string, Set<Emit>> | undefined;
}
const listeners = (globalThis.commonsListeners ??= new Map());

export function listen(file: string, emit: Emit) {
  const target = path(file);
  const group = listeners.getOrInsertComputed(target, () => new Set<Emit>());
  group.add(emit);
  return () => {
    group.delete(emit);
    if (!group.size) listeners.delete(target);
  };
}

export function change<T>(file: string, run: (db: Database) => T) {
  const target = path(file);
  const before = statSync(target);
  const same = (other: typeof before) => before.dev === other.dev && before.ino === other.ino;
  if (same(statSync(file))) throw new Error("commons: separate store required");
  using db = new Database(target, { readwrite: true });
  db.exec("PRAGMA busy_timeout=25; PRAGMA synchronous=NORMAL");
  if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal")
    throw new Error("commons: WAL required");
  const result = db.transaction(() => run(db)).immediate();
  if (!same(statSync(target))) throw new Error("commons: store replaced during write");
  if (written.has(db))
    for (const emit of listeners.get(target) ?? [])
      void emit().catch(() => console.error("commons: change notification failed"));
  return result;
}

export function look(
  { file, space, author }: { file: string; space: Space; author: string },
  how: Look["how"],
  names: string[],
) {
  if (!names.length) return;
  try {
    change(file, (db) => {
      const save = db.query("INSERT INTO look(space,topic,session,at,how) VALUES(?,?,?,?,?)");
      const now = Date.now();
      for (const topic of new Set(names)) save.run(space, topic, author, now, how);
    });
  } catch (error) {
    warn("lookup", error, () => console.error("commons: lookup not recorded"));
  }
}

export function store(file: string, storage: Plugin.Context["storage"]) {
  let ready = false;
  async function prepare() {
    if (ready) return;
    const rows = (await Promise.all(Space.literals.map((space) => legacy(storage, space)))).flat();
    const target = path(file);
    if (!existsSync(target)) closeSync(openSync(target, "a", 0o600));
    change(file, (db) => {
      db.exec(schema);
      const seen = db.query(
        `SELECT 1 FROM event WHERE space=? AND topic=? AND kind=? AND session=? AND at=? AND data=?`,
      );
      for (const row of rows.toReversed().toSorted((a, b) => a.at - b.at))
        if (!seen.get(row.space, row.topic, row.kind, row.session, row.at, JSON.stringify(row.data))) append(db, row);
    });
    ready = true;
  }
  return { file, prepare };
}
export type Store = ReturnType<typeof store>;
