import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import path from "node:path";
import { within } from "../guard/paths.ts";
import { attended } from "../guard/policy.ts";
import { maintainer } from "../sessions/roles.ts";
import { serial } from "../sessions/writes.ts";
import { type Audience, counts, recording } from "./counts.ts";
import { active, inspect, type Look, type Note, participates, type Reading, type Stored } from "./events.ts";
import { extend, select } from "./extras.ts";
import { checkedSpace, classify, display } from "./policy.ts";
import { body, type Snapshot, type Topic as Card } from "./rpc.ts";
import { recent } from "./store.ts";
import { receipts, traces, type Notice, type Version } from "./timeline.ts";
import { blocked, live, member, people, projectAll, ranking, type Topic } from "./topics.ts";

const iso = (at: number) => new Date(at).toISOString();
const space = "personal";
type Visible = Audience["visible"];

async function place(directory: string, signal: AbortSignal, check: typeof checkedSpace) {
  if (!path.isAbsolute(directory) || attended.some((root) => within(directory, root))) return;
  while (!lstatSync(directory, { throwIfNoEntry: false })) {
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
  return check(directory, signal);
}

async function audience(host: Database, signal: AbortSignal, strict: boolean) {
  const rows = host
    .query<{ id: string; at: number }, []>("SELECT id,time_updated AS at FROM session_v2 WHERE parent_id IS NULL")
    .all();
  const visible: Visible = new Map();
  for (let i = 0; i < rows.length; i += 200) {
    signal.throwIfAborted();
    const ids = rows.slice(i, i + 200).map(({ id }) => id);
    for (const [id, person] of people(host, [], ids)) visible.set(id, person);
    await Bun.sleep(0);
  }
  const { personal, failed } = await retainPersonal(visible, signal, strict ? "records" : "snapshot");
  return { visible, personal, failed, updated: new Map(rows.map(({ id, at }) => [id, at])) };
}

export async function retainPersonal(
  visible: Visible,
  signal: AbortSignal,
  source: "activity" | "records" | "snapshot",
) {
  const dirs = [...new Set([...visible.values()].map((person) => person.directory))];
  const personal = new Set<string>();
  const errors = new Set<string>();
  for (let i = 0; i < dirs.length; i += 8) {
    await Promise.all(
      dirs.slice(i, i + 8).map(async (directory) => {
        try {
          if ((await place(directory, signal, source === "snapshot" ? classify : checkedSpace)) === space)
            personal.add(directory);
        } catch {
          if (source === "records") errors.add(directory);
        }
      }),
    );
    signal.throwIfAborted();
  }
  const failed = new Set<string>();
  for (const [id, person] of visible) {
    if (errors.has(person.directory)) failed.add(id);
    if (!personal.has(person.directory)) visible.delete(id);
  }
  return { personal, failed };
}

function parks(visible: Visible) {
  const rows: Parameters<typeof blocked>[2] = new Map();
  for (const [id, person] of visible) {
    const block = person.block;
    if (!block || (block.on && !visible.has(block.on))) continue;
    const { topic, ...details } = block;
    rows.set(id, { topic, row: { ...member(person), ...details } });
  }
  return rows;
}

type Mark = { session: string; item: Version; at: number; form: Notice["form"]; seen: number | null };
type Cursor = { through: number; marks: Mark[] };
type Cache = { seq: number; rows: Stored[]; cursors: Map<string, Cursor>; key?: string; card?: Card };

async function marks(host: Database, first: Stored, session: string, cached?: Cursor) {
  const through = host
    .query<{ seq: number | null }, [string]>(
      "SELECT max(seq) AS seq FROM session_message WHERE session_id=? AND type='synthetic'",
    )
    .get(session)!.seq;
  if (through === null) return { through: -1, marks: [] };
  if (cached && (cached.through > through || cached.marks.some((mark) => mark.form === "note" && mark.seen === null)))
    cached = undefined;
  if (cached?.through === through) return cached;
  let after =
    cached?.through ??
    (host
      .query<{ seq: number }, [string, number]>(
        "SELECT seq FROM session_message WHERE session_id=? AND time_created>=? ORDER BY time_created LIMIT 1",
      )
      .get(session, first.at)?.seq ?? through + 1) - 1;
  const rows = cached?.marks.slice() ?? [];
  while (after < through) {
    const end =
      host
        .query<{ seq: number }, [string, number, number]>(
          "SELECT seq FROM session_message WHERE session_id=? AND type='synthetic' AND seq>? AND seq<=? ORDER BY seq LIMIT 1 OFFSET 63",
        )
        .get(session, after, through)?.seq ?? through;
    for (const { item, at, form, seen } of traces(host, space, first.topic, [session], [after, end]))
      if (item.join >= first.seq) rows.push({ session, item, at, form, seen });
    after = end;
    await Bun.sleep(0);
  }
  return { through, marks: rows };
}

function latest<T extends { at: string }>(rows: T[]) {
  return {
    total: rows.length,
    rows: rows
      .toReversed()
      .toSorted((a, b) => b.at.localeCompare(a.at))
      .slice(0, 20),
  };
}

const message = ({ seq, session, at, data }: Note | Topic["posts"][number]) => ({
  seq,
  author: session,
  at: iso(at),
  text: data.text,
});

type Reader = Omit<Look, "topic"> & { board: number | null; channel: number | null };
type Detail = {
  events: Stored[];
  mail: ReturnType<typeof receipts>;
  waiting: Card["waiting"];
  reads: Reader[];
  news: Mark[];
};

function reminder(note: Note | undefined, mail: Detail["mail"]) {
  if (!note) return;
  const origin = JSON.stringify(["commons", note.seq]);
  return mail.find((row) => row.origin === origin);
}

function card(topic: Topic, { events, waiting, mail, reads, news }: Detail): Card {
  const { name, kind, keeper, tagline, note, posts, members } = topic;
  const notes = events.filter((row) => row.kind === "note");
  const versions = notes.map((row, i) => ({ ...message(row), version: i + 1 })).toReversed();
  const current = versions.shift();
  const seen = new Set<string>();
  const handed = new Map<string, number>();
  for (const mark of news) {
    if (mark.form === "note" && mark.seen !== null && mark.item.note === note?.seq) seen.add(mark.session);
    handed.set(mark.session, Math.max(mark.at, handed.get(mark.session) ?? 0));
  }
  if (note) for (const { session, board } of reads) if (board !== null && board >= note.at) seen.add(session);
  const recheck = reminder(note, mail);
  const joins = events.flatMap((row) => {
    if (row.kind !== "join") return [];
    const { why, ref } = row.data;
    const letter = why === "mail" && mail.find((entry) => entry.id === ref);
    if (why === "mail" && !letter) return [];
    return [
      { at: iso(row.at), id: row.session, why, ...(letter && letter.from !== row.session && { from: letter.from }) },
    ];
  });
  return {
    name,
    ...display(name, kind),
    ...(tagline && { tagline }),
    keeper: keeper.id,
    last: iso(Math.max(topic.at, posts[0]?.at ?? 0)),
    ...(note &&
      current && {
        ...(note.data.headline && { headline: note.data.headline }),
        until: iso(note.data.until),
        note: {
          ...current,
          source: note.data.source,
          ...(note.data.sooner && { sooner: note.data.sooner }),
          seen: [...seen],
        },
      }),
    ...(recheck && { recheck: iso(recheck.sent) }),
    versions: versions.slice(0, 10),
    versions_omitted: Math.max(0, versions.length - 10),
    waiting,
    active: [...members.keys()],
    posts: posts.slice(0, 100).map((post) => ({
      ...message(post),
      ...(post.data.state && { state: post.data.state }),
      seen: reads.flatMap(({ session, channel }) => (channel !== null && channel >= post.at ? [session] : [])),
    })),
    posts_omitted: Math.max(0, posts.length - 100),
    joins: latest(joins),
    letters: latest(
      mail.flatMap(({ from, to, subject, sent }) => (from !== to ? [{ at: iso(sent), from, to, subject }] : [])),
    ),
    handed: latest([...handed].map(([id, at]) => ({ id, at: iso(at) }))),
    looked: {
      total: reads.length,
      rows: reads.slice(0, 20).map(({ session: id, at, how }) => ({ id, at: iso(at), how })),
    },
  };
}

type Source = {
  file: string | Reading;
  host: Database;
  visible: Visible;
  personal: Set<string>;
  failed: ReadonlySet<string>;
  blocks: ReturnType<typeof parks>;
  readers: string;
  signal: AbortSignal;
};

function lookups({ file, readers }: Source, first: Stored) {
  return inspect(file, (db) => {
    if (recording(db) === undefined) return [];
    return db
      .query<Reader, [string, number, string]>(
        `SELECT session,at,how,board,channel FROM (
          SELECT session,at,how,rowid AS seq,
            max(at) FILTER (WHERE how IN ('board','push')) OVER (PARTITION BY session) AS board,
            max(at) FILTER (WHERE how='channel') OVER (PARTITION BY session) AS channel,
            row_number() OVER (PARTITION BY session ORDER BY at DESC,rowid DESC) AS rank
          FROM look WHERE space='personal' AND topic=? AND at>=? AND session IN (SELECT value FROM json_each(?))
        ) WHERE rank=1 ORDER BY at DESC,seq DESC`,
      )
      .all(first.topic, first.at, readers);
  });
}

async function build(source: Source, rows: Stored[], topic: Topic, cache: Cache) {
  const { file, host, visible, blocks, signal } = source;
  const { name } = topic;
  const letters = receipts(file, space, name, { since: rows[0].at, timeout: 0 });
  if (source.failed.size) {
    const target = reminder(topic.note, letters)?.to;
    if (target && source.failed.has(target)) throw new Error("Cannot check reminder recipient");
  }
  const mail = letters.filter(
    ({ from, to, automation, directory }) =>
      !automation && source.personal.has(directory) && visible.has(from) && visible.has(to),
  );
  const events = rows.filter(
    (row) =>
      (participates(row.kind) || row.kind === "remove") &&
      visible.has(row.session) &&
      (row.kind !== "keep" || visible.has(row.data.to)),
  );
  const waiting = blocked(visible, topic, blocks).map(({ title, since, ...row }) => {
    return since === undefined ? row : { ...row, since: iso(since) };
  });
  const ids = new Set(events.flatMap((row) => (row.kind === "keep" ? [row.session, row.data.to] : [row.session])));
  const news = [];
  const allowed = new Set(events.map((row) => row.seq));
  for (const id of ids) {
    signal.throwIfAborted();
    const cursor = await marks(host, rows[0], id, cache.cursors.get(id));
    cache.cursors.set(id, cursor);
    for (const mark of cursor.marks) {
      const { join, note, post } = mark.item;
      if (allowed.has(join) && (!note || allowed.has(note)) && (!post || allowed.has(post))) news.push(mark);
    }
  }
  const detail = { events, waiting, mail, reads: lookups(source, rows[0]), news };
  const key = JSON.stringify([detail, [...topic.members], topic.keeper.id]);
  if (key !== cache.key) {
    cache.card = card(topic, detail);
    cache.key = key;
  }
  const result = cache.card!;
  const rank = ranking(topic, rows, visible, Date.now());
  return rank && result.note ? { ...result, note: { ...result.note, rank } } : result;
}

function screenJSON(input: unknown, visible: Visible) {
  const ids = new Set<string>();
  const pattern = /\bses_[A-Za-z0-9_-]{1,60}(?![A-Za-z0-9_-])/gu;
  const screen = (text: string) =>
    text.replace(pattern, (id) => {
      if (!visible.has(id)) return "[hidden]";
      ids.add(id);
      return id;
    });
  const safe = JSON.stringify(input, (key, value) => {
    if (typeof value !== "string" || ["name", "label", "topic", "what"].includes(key)) return value;
    if (key === "reason" || key === "why") {
      const text = value.replace(pattern, (id) => (visible.has(id) ? id : "[hidden]"));
      const clipped = Array.from(text).slice(0, 200).join("");
      if (clipped.length < text.length && /[A-Za-z0-9_-]/u.test(text[clipped.length]))
        return screen(clipped.replace(/\bses_[A-Za-z0-9_-]*$/u, "…"));
      return screen(clipped);
    }
    return screen(value);
  });
  const names: Record<string, Snapshot["people"][string]> = {};
  for (const id of ids) {
    const { title, role, closed } = visible.get(id)!;
    names[id] = {
      title: title && screen(title),
      ...(role && { role: maintainer(role) ? "ongoing" : role.role }),
      ...(closed && { closed: true }),
    };
  }
  return { safe, people: names };
}

function copies(
  cards: Card[],
  visible: Visible,
  stats: Pick<Snapshot, "days" | "last24h">,
  options: { now: number; extra: ReturnType<typeof extend> },
) {
  const at = iso(options.now);
  function screen(topics: Card[], pulse?: Snapshot["pulse"]) {
    const { safe, people: names } = screenJSON({ topics, pulse }, visible);
    const result: Pick<Snapshot, "topics" | "pulse"> = JSON.parse(safe);
    return { space, people: names, ...result, ...stats };
  }
  function fit(): Snapshot {
    const payload = select(cards, options.extra, {
      measure(topics, pulse) {
        const data = screen(topics, pulse);
        const size = Buffer.byteLength(JSON.stringify({ ...data, at, rev: "0".repeat(64) }));
        return { data, size, people: data.people };
      },
      weigh(row) {
        const { safe, people: names } = screenJSON(row, visible);
        return { size: Buffer.byteLength(safe), people: names };
      },
    });
    if (!payload) throw new Error("commons: snapshot exceeds size or people limit");
    const canonical = body(payload);
    const rev = new Bun.CryptoHasher("sha256").update(JSON.stringify(canonical)).digest("hex");
    return { at, rev, ...canonical };
  }
  return { at, fit, full: () => body(screen(options.extra.topics, options.extra.pulse)) };
}

const priority = (topic: Card) => (topic.waiting.length ? 2 : topic.recheck ? 1 : 0);

async function load(file: string | Reading, cache: Map<string, Cache>, signal: AbortSignal) {
  const { heads, through } = inspect(file, (db) => ({
    through: db.query<{ id: number }, []>("SELECT coalesce(max(id),0) AS id FROM pulse").get()!.id,
    heads: db
      .query<{ topic: string; seq: number }, []>(
        "SELECT topic,max(seq) AS seq FROM journal WHERE space='personal' GROUP BY topic HAVING kind<>'close' ORDER BY topic",
      )
      .all(),
  }));
  const names = new Set(heads.map(({ topic }) => topic));
  for (const name of cache.keys()) if (!names.has(name)) cache.delete(name);
  const events = [];
  for (const { topic, seq } of heads) {
    let entry = cache.get(topic);
    if (entry?.seq !== seq) {
      signal.throwIfAborted();
      const rows = inspect(file, (db) => active(db, space, topic));
      const cursors = entry && entry.rows[0]?.seq === rows[0]?.seq ? entry.cursors : new Map<string, Cursor>();
      entry = { seq, rows, cursors };
      cache.set(topic, entry);
      await Bun.sleep(0);
    }
    events.push(...entry.rows);
  }
  return { events, through };
}

async function collect(
  file: string | Reading,
  host: Database,
  signal: AbortSignal,
  { cache, tally } = { cache: new Map<string, Cache>(), tally: counts(file) },
) {
  const who = await audience(host, signal, typeof file !== "string");
  const { visible, personal, failed } = who;
  const { events: all, through } = await load(file, cache, signal);
  const now = Date.now();
  const { rows } = recent(all, now);
  const readers = JSON.stringify([...visible.keys()]);
  const events = Map.groupBy(rows, (row) => row.topic);
  const topics = projectAll(rows, visible);
  const source = { file, host, visible, personal, failed, blocks: parks(visible), readers, signal };
  const cards = [];
  for (const [name, topic] of topics) {
    if (!live(topic, now)) continue;
    cards.push(await build(source, events.get(name)!, topic, cache.get(name)!));
    await Bun.sleep(0);
  }
  const sorted = cards.toSorted((a, b) => priority(b) - priority(a) || b.last.localeCompare(a.last));
  const result = copies(sorted, visible, await tally(who, now, signal), {
    now,
    extra: inspect(file, (db) => extend(db, sorted, { visible, events, now, through })),
  });
  return { ...result, failed };
}

export async function rebuild(view: Reading, signal: AbortSignal) {
  const { at, full, fit, failed } = await collect(view, view.host, signal);
  return { at, full: full(), fit, failed };
}

export function snapshot(file: string) {
  const saved = { cache: new Map<string, Cache>(), tally: counts(file) };
  const lock = Symbol("commons.snapshot");
  return (signal: AbortSignal) =>
    serial(lock, async () => {
      signal.throwIfAborted();
      using host = new Database(file, { readonly: true });
      host.run("PRAGMA busy_timeout=0");
      return (await collect(file, host, signal, saved)).fit();
    });
}
