import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as board from "./board.ts";
import * as channel from "./channel.ts";
import { active, append, change, inspect, memberships, pulse, store } from "./events.ts";
import { snapshot } from "./snapshot.ts";
import type { Access } from "./store.ts";

const name = "release";
const space = "personal";
const signal = new AbortController().signal;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
let root: string;
let host: Database;
let keeper: Access;
let peer: Access;
let read: ReturnType<typeof snapshot>;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "commons-"));
  execFileSync("git", ["init", "--quiet", root]);
  const file = `${root}/host.db`;
  host = new Database(file);
  host.exec(`
    CREATE TABLE session_v2(id TEXT PRIMARY KEY,title,directory,parent_id,fork_session_id,time_archived,metadata,time_updated);
    CREATE TABLE session_message(id,session_id,type,seq,time_created,data);
  `);
  for (const id of ["ses_keeper", "ses_peer", "ses_other"])
    host.query("INSERT INTO session_v2(id,title,directory,time_updated) VALUES(?,?,?,0)").run(id, id, root);
  const storage = store(file, { get: async () => undefined });
  await storage.prepare();
  keeper = { ...storage, author: "ses_keeper", space, signal };
  peer = { ...keeper, author: "ses_peer" };
  read = snapshot(file);
});

afterEach(() => {
  host.close();
  rmSync(root, { recursive: true });
});

function open() {
  return change(keeper.file, (db) => {
    const stamp = { topic: name, space, session: keeper.author, at: Date.now() } as const;
    const life = append(db, { ...stamp, kind: "open", data: { kind: "board", tagline: "Ship dates" } });
    const note = append(db, {
      ...stamp,
      kind: "note",
      data: { headline: "Tomorrow", text: "Noon", source: "Calendar", until: stamp.at + 60_000, repos: [] },
    });
    return { life, note };
  });
}

test("subscribing, reacting and changing a vote never join the author or mark a read", async () => {
  const { note } = open();
  const post = await channel.run(keeper, { post: { topic: name, text: "Earlier?", idea: true } });
  const id = post.rows[0].id!;
  await board.run(peer, { subscribe: { name, reason: "Scheduling", bell: true } });
  await board.run(peer, { react: { name, note, what: "thanks" } });
  await channel.run(peer, { vote: { topic: name, post: id, vote: "up" } });
  await channel.run(peer, { vote: { topic: name, post: id, vote: "down" } });
  expect(inspect(keeper.file, (db) => memberships(db, peer.author))).toEqual([]);
  const [topic] = (await read(signal)).topics;
  expect(topic.active).toEqual([keeper.author]);
  expect(topic.looked.total).toBe(0);
  expect(topic.posts[0]).toMatchObject({
    on: note,
    seen: [],
    votes: { up: [], up_total: 0, down: [peer.author], down_total: 1 },
  });
  expect(topic.note?.reactions).toEqual([{ what: "thanks", total: 1, ids: [peer.author] }]);
  expect(topic.subscribers?.total).toBe(1);
  await channel.run(peer, { vote: { topic: name, post: id, vote: "clear" } });
  expect((await read(signal)).topics[0].posts[0].votes?.down_total).toBe(0);
});

test("hidden targets disappear on a cached read without hiding the post or counting a stale subscriber", async () => {
  open();
  await board.run(peer, { subscribe: { name, reason: "Scheduling", levels: "important", bell: true } });
  const sent = await channel.run(keeper, {
    post: { topic: name, text: "Early", level: "urgent", why: "Ask ses_peer", to: [peer.author, "ses_other"] },
  });
  expect(sent.reach).toEqual(
    expect.arrayContaining([
      { session: peer.author, loudness: "interrupt" },
      { session: "ses_other", loudness: "quiet" },
    ]),
  );
  expect((await read(signal)).topics[0].subscribers?.people).toBe(1);
  host.exec("UPDATE session_v2 SET title='[REFUSALS] Hidden' WHERE id='ses_peer'");
  const next = await read(signal);
  expect(JSON.stringify(next)).not.toContain(peer.author);
  expect(next.topics[0].subscribers?.people).toBe(0);
  expect(next.topics[0].posts[0]).toMatchObject({ why: "Ask [hidden]", to: ["ses_other"] });
});

test("only the current opening supplies subscriptions and activity, even with no open row", async () => {
  const { life } = open();
  await board.run(peer, { subscribe: { name, reason: "Scheduling" } });
  expect((await read(signal)).topics[0].life).toBe(life);
  await board.run(keeper, { clear: name });
  const next = change(keeper.file, (db) =>
    append(db, { topic: name, space, session: keeper.author, at: Date.now(), kind: "post", data: { text: "Again" } }),
  );
  await channel.run(keeper, { post: { topic: name, text: "Second" } });
  const current = await read(signal);
  expect(current.topics[0].life).toBe(next);
  expect(current.topics[0].subscribers?.rows).toEqual([]);
  expect(current.pulse?.rows.map((row) => row.life)).toEqual([next]);
  expect(inspect(keeper.file, (db) => active(db, space, name))[0].seq).toBe(next);
});

test("a busy snapshot keeps board discussions, subscriptions and recent activity ahead of older history", async () => {
  const { life, note } = open();
  const { first: post, current: edition } = change(keeper.file, (db) => {
    const stamp = { space, session: keeper.author, at: Date.now() } as const;
    let first = 0;
    for (const topic of ["early", "late"]) {
      const row = { ...stamp, topic, at: stamp.at - (topic === "early" ? 2 : 1) };
      const start = append(db, { ...row, kind: "open", data: { kind: "channel", tagline: topic } });
      const roots = [];
      for (let i = 0; i < 90; i++) {
        const seq = append(db, { ...row, kind: "post", data: { text: "📅".repeat(800) } });
        first ||= seq;
        pulse(db, { ...row, life: start, act: "post" });
        if (i < 60) roots.push(seq);
      }
      const sub = { ...row, session: "ses_other" };
      for (const seq of roots) {
        append(db, { ...sub, kind: "subscribe", data: { reason: "📅".repeat(200), levels: "all", post: seq } });
        pulse(db, { ...sub, life: start, act: "subscribe", peer: keeper.author });
      }
    }
    const row = { ...stamp, topic: name, at: stamp.at + 3 };
    append(db, { ...row, kind: "post", data: { text: "Earlier?", on: note } });
    pulse(db, { ...row, life, act: "comment" });
    const current = append(db, {
      ...row,
      kind: "note",
      data: { headline: "Today", text: "Ten", source: "Calendar", until: row.at + 60_000, repos: [] },
    });
    pulse(db, { ...row, life, act: "note" });
    append(db, { ...row, kind: "post", data: { text: "Confirmed", on: current } });
    pulse(db, { ...row, life, act: "comment" });
    return { first, current };
  });
  await board.run(peer, { subscribe: { name: "early", post, reason: "Scheduling" } });
  const result = await read(signal);
  const [boardCard, late, early] = result.topics;
  expect(boardCard.posts.map((entry) => entry.on)).toEqual([edition, note]);
  expect(boardCard.versions).toEqual([]);
  expect(boardCard.versions_omitted).toBe(1);
  expect(late.posts).toHaveLength(90);
  expect(late.subscribers?.rows).toHaveLength(60);
  expect(early.subscribers!.rows.length).toBeGreaterThan(40);
  expect(early.posts_omitted).toBeGreaterThan(0);
  expect(early.posts).toHaveLength(90 - early.posts_omitted);
  expect(early.posts.at(-1)?.seq).toBe(post + early.posts_omitted);
  expect(early.subscribers?.rows[0]).toMatchObject({ id: peer.author, post });
  expect(result.pulse?.rows.at(-1)?.act).toBe("subscribe");
  expect(result.pulse?.since).toBe(result.pulse!.through - result.pulse!.rows.length);
  expect(size(result)).toBeLessThanOrEqual(524_288);
});

test("the extension limit trims optional detail before older posts and keeps urgent rank", async () => {
  const topic = "urgent";
  const role = { root: keeper.author, scope: "Release", role: "coordinator" };
  host.query("UPDATE session_v2 SET metadata=? WHERE id=?").run(JSON.stringify({ sessionRole: role }), keeper.author);
  await board.run(keeper, {
    post: {
      name: topic,
      kind: "channel",
      tagline: "Order",
      headline: "Review",
      text: "First",
      source: "Calendar",
      until: Date.now() + 60_000,
      rank: [peer.author],
    },
  });
  const stamp = { space, topic, session: keeper.author, at: Date.now() } as const;
  const reason = "📅".repeat(200);
  const to = ["a", "b", "c", "d", "e"].map((letter) => `ses_${letter.repeat(60)}`);
  for (const id of to) host.query("INSERT INTO session_v2(id,directory,time_updated) VALUES(?,?,0)").run(id, root);
  function posts(db: Database, count: number) {
    let seq = 0;
    for (let i = 0; i < count; i++) {
      seq = append(db, {
        ...stamp,
        kind: "post",
        data: { text: `Batch ${i}`, idea: true, why: reason, level: "important", to },
      });
    }
    return seq;
  }
  change(keeper.file, (db) => {
    const post = posts(db, 40);
    for (let i = 0; i < 100; i++) {
      const session = `ses_sub_${i}`;
      host.query("INSERT INTO session_v2(id,directory,time_updated) VALUES(?,?,0)").run(session, root);
      const who = { ...stamp, session, at: stamp.at + i };
      append(db, { ...who, kind: "subscribe", data: { reason, levels: "all" } });
      append(db, { ...who, kind: "react", data: { seq: post, what: "ready" } });
      append(db, { ...who, kind: "vote", data: { post, vote: "up" } });
    }
  });
  const trimmed = await read(signal);
  const [card] = trimmed.topics;
  expect(trimmed.pulse).toEqual({ rows: [], since: 1, through: 1 });
  expect(card.posts[0].reactions).toEqual([{ what: "ready", total: 100, ids: [] }]);
  expect(card.posts[0].votes).toMatchObject({ up_total: 100, up: [] });
  expect(card.subscribers?.total).toBe(100);
  expect(card.subscribers?.rows[0].id).toBe("ses_sub_99");
  expect(trimmed.people.ses_sub_0).toBeUndefined();
  expect(card.posts).toHaveLength(40);
  change(keeper.file, (db) => posts(db, 60));
  const result = await read(signal);
  const [urgent] = result.topics;
  expect(urgent.posts[0].idea).toBe(true);
  expect(urgent.note?.rank).toEqual([peer.author]);
  expect(urgent.posts_omitted).toBeGreaterThan(0);
  expect(urgent.posts).toHaveLength(100 - urgent.posts_omitted);
  expect(urgent.posts.length).toBeGreaterThan(60);
  const { life, levels, subscribers, ...base } = urgent;
  const messages = urgent.posts.map(({ seq, author, at, text, seen }) => ({ seq, author, at, text, seen }));
  const people = { [keeper.author]: result.people[keeper.author], [peer.author]: result.people[peer.author] };
  const plain = { ...result, people, pulse: undefined, topics: [{ ...base, posts: messages }] };
  expect(size(result) - size(plain)).toBeLessThanOrEqual(98_304);
});

test("a retained post can cover a person in the base before extensions stop fitting altogether", async () => {
  open();
  host.query("UPDATE session_v2 SET title=? WHERE id='ses_other'").run("雪".repeat(160));
  const stamp = { space, session: keeper.author, at: Date.now() } as const;
  const note = { text: "Today", source: "Calendar", until: stamp.at + 60_000, repos: [] };
  const data = { ...note, level: "important", why: "📅".repeat(200) } as const;
  change(keeper.file, (db) => {
    for (let i = 0; i < 102; i++) append(db, { ...stamp, topic: `notice_${i}`, kind: "note", data });
    append(db, { ...stamp, topic: name, kind: "note", data: { ...data, why: "Ask ses_other" } });
  });
  await channel.run(keeper, { post: { topic: name, text: "Earlier?", level: "important", why: data.why } });
  await channel.run(keeper, { post: { topic: name, text: "Ask ses_other" } });
  const selected = (await read(signal)).topics.find((entry) => entry.name === name)!;
  expect(selected.note?.why).toBe("Ask ses_other");
  expect(selected.posts.map((post) => post.text)).toEqual(["Ask ses_other"]);
  change(keeper.file, (db) => {
    append(db, { ...stamp, topic: "overflow", kind: "note", data });
  });
  const fallback = await read(signal);
  const restored = fallback.topics.find((entry) => entry.name === name)!;
  expect(fallback.pulse).toBeUndefined();
  expect(restored.life).toBeUndefined();
  expect(restored.versions).toHaveLength(1);
  expect(restored.posts).toHaveLength(2);
});

test("a named board read shows each member's latest finished notice since joining", async () => {
  const { life, note } = open();
  await channel.run(peer, { join: name });
  await channel.run(peer, { leave: name });
  await channel.run(peer, { join: name });
  const rows = inspect(keeper.file, (db) => active(db, space, name, "members"));
  const [before, join] = rows.filter((row) => row.kind === "join").map((row) => row.seq);
  let seq = 0;
  function add(type: string, data: object, id = peer.author) {
    host
      .query("INSERT INTO session_message VALUES(?,?,?,?,?,?)")
      .run(`msg_${++seq}`, id, type, seq, seq, JSON.stringify(data));
    return seq;
  }
  const part = (topic: string, version = {}) => ({ topic, note, post: 0, join, member: 0, ...version });
  const send = (id: string, form: string, first: object, more: object[] = []) =>
    add("synthetic", { metadata: { source: "commons", space, session: id, form, ...first, more } }, id);
  const notice = (form: string, first: object, ...more: object[]) => send(peer.author, form, first, more);
  const reply = (error?: object, id?: string) => add("assistant", { time: { completed: 1 }, error }, id);
  const last = async (id = peer.author) => {
    const [row] = (await board.run(keeper, { name })).rows;
    if (!("followers" in row)) throw new Error("No followers");
    return row.followers?.find((row) => row.id === id)?.heard;
  };

  notice("note", part(name, { note: 0 }));
  expect(await last()).toBeUndefined();
  reply();
  expect(await last()).toEqual({ form: "note", at: 1, current: false });
  const digest = notice("digest", part("early"), part("late"), part(name));
  reply();
  notice("digest", part("early"), part("late"), part("other"), part(name));
  notice("line", part("early"));
  notice("line", part(name, { join: before }));
  reply();
  const line = notice("line", part(name));
  reply({ type: "aborted" });
  expect(await last()).toEqual({ form: "digest", at: digest, current: true });
  reply();
  expect(await last()).toEqual({ form: "line", at: line, current: true });

  send(keeper.author, "note", part(name, { join: life }));
  const latest = send(keeper.author, "line", part(name, { join: life }));
  reply(undefined, keeper.author);
  expect(await last(keeper.author)).toEqual({ form: "line", at: latest, current: true });
  expect(await last()).toEqual({ form: "line", at: line, current: true });
});
