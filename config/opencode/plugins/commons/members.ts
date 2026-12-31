import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { type Database, SQLiteError } from "bun:sqlite";
import type { Receipts } from "../mail/receipts.ts";
import { opened } from "../mail/store.ts";
import { tag } from "../sessions/tags.ts";
import { subscriptions } from "./controls.ts";
import { active, append, change, inspect, memberships, pulse, read, type Store, type Stored } from "./events.ts";
import { classify, type Space } from "./policy.ts";
import { live, opening, people, project } from "./topics.ts";

type Address = Pick<Stored, "space" | "topic">;

function currentTopic(db: Database, host: Database, address: Address) {
  const events = active(db, address.space, address.topic, "members");
  return project(events, people(host, events));
}

function requireOpen(file: string, host: Database, address: Address, tool: "mail" | "session_park") {
  let found;
  try {
    found = inspect(file, (db) => currentTopic(db, host, address));
  } catch {
    throw new Error(
      `${tool}: couldn't check the topic. Omit topic to ${tool === "mail" ? "send" : "park"} without it.`,
    );
  }
  if (!found || !live(found, Date.now()))
    throw new Error(`${tool}: "${address.topic}" isn't open in this space. Check board({}) or omit topic.`);
  return found.life;
}

export function requireTopic(file: string, host: Database, space: Space, name: string) {
  return requireOpen(file, host, { space, topic: name }, "mail");
}

function previous(db: Database, { space, topic }: Address, sent: number) {
  const history = read(db, space, topic).filter((row) => row.at <= sent);
  const rows = history.slice(history.findLastIndex(({ kind }) => kind === "close") + 1);
  return rows.length ? opening(rows).seq : undefined;
}

export function delivered(box: Receipts) {
  type Letter = Address & { id: string; session: string; to: string; at: number; sent: number; life: number | null };
  const letters = box.db
    .query<Letter, [string]>(
      `SELECT r.id,r.sender AS session,r.recipient AS "to",r.delivered AS at,t.life,
      r.mail ->> '$.topicSpace' AS space,r.mail ->> '$.topic' AS topic,r.mail ->> '$.sent' AS sent
      FROM topic_delivery t CROSS JOIN receipt r ON r.host=t.host AND r.id=t.id
      WHERE t.host=? AND r.status='delivered' ORDER BY r.delivered`,
    )
    .all(box.host);
  if (!letters.length) return;
  change(box.host, (db) => {
    const record = db.query("INSERT OR IGNORE INTO mailed(id) VALUES(?)");
    for (const { id, sent, ...row } of letters) {
      if (!record.run(id).changes) continue;
      const life = row.life ?? previous(db, row, sent);
      if (life) pulse(db, { ...row, life, act: "mail" });
    }
  });
  box.db.run("DELETE FROM topic_delivery WHERE host=? AND id IN (SELECT value FROM json_each(?))", [
    box.host,
    JSON.stringify(letters.map(({ id }) => id)),
  ]);
}

async function parkSpace(file: string, id: string, caller: string, signal: AbortSignal) {
  const visible = opened(file, (db) => people(db, [], [id, caller]));
  const target = visible.get(id);
  const from = visible.get(caller);
  if (!target || target.closed || !from || from.closed)
    throw new Error("session_park: a topic needs visible, open sessions. Omit topic to park without it.");
  const area = (directory: string) =>
    classify(directory, signal).catch(() => {
      throw new Error("session_park: couldn't check the topic space. Omit topic to park without it.");
    });
  const space = await area(target.directory);
  if (from.directory !== target.directory && (await area(from.directory)) !== space)
    throw new Error("session_park: a topic needs both sessions in the same space. Omit topic to park without it.");
  return space;
}

export async function requireParkTopic(file: string, id: string, name: string, call: ToolContext) {
  const space = await parkSpace(file, id, call.sessionID, call.signal);
  opened(file, (host) => requireOpen(file, host, { space, topic: name }, "session_park"));
}

function add(file: string, address: Address, sessions: string[], data: { why: "park" } | { why: "mail"; ref: string }) {
  change(file, (db) => {
    const current = opened(file, (host) => currentTopic(db, host, address));
    if (!current || !live(current, Date.now())) throw new Error(`${data.why}: topic no longer open`);
    const stamp = { ...address, at: Date.now() };
    for (const session of sessions)
      if (!current.members.has(session)) append(db, { ...stamp, session, kind: "join", data });
  });
}

export function join(file: string, space: Space, name: string, letter: { from: string; to: string; id: string }) {
  add(file, { space, topic: name }, [letter.from, letter.to], { why: "mail", ref: letter.id });
}

export async function joinPark(file: string, id: string, name: string) {
  const space = await parkSpace(file, id, id, AbortSignal.timeout(1000));
  add(file, { space, topic: name }, [id], { why: "park" });
}

function close(db: Database, session: string) {
  const at = Date.now();
  for (const { space, topic } of memberships(db, session))
    append(db, { space, topic, session, at, kind: "leave", data: { why: "closed" } });
  const topics = db.query<Address, [string]>(
    "SELECT DISTINCT space,topic FROM control WHERE session=? AND kind='subscribe'",
  );
  for (const { space, topic } of topics.all(session)) {
    const rows = active(db, space, topic, "writing");
    for (const sub of subscriptions(rows)) {
      if (sub.session !== session) continue;
      const { post } = sub.data;
      const stamp = { space, topic, session, at };
      append(db, { ...stamp, kind: "unsubscribe", data: { ...(post && { post }), why: "closed" } });
      pulse(db, {
        ...stamp,
        life: opening(rows).seq,
        act: "unsubscribe",
        peer: rows.find((row) => row.seq === post)?.session,
      });
    }
  }
}

async function leave(store: Store, session: string, signal: AbortSignal, delay = 0) {
  try {
    await store.prepare();
    change(store.file, (db) => close(db, session));
  } catch (error) {
    if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) {
      setTimeout(() => {
        if (!signal.aborted) void leave(store, session, signal, Math.min(1000, 25 + 2 * delay));
      }, delay);
    } else console.error("commons: leave failed", error instanceof Error ? error.name : "unknown");
  }
}

export async function watch(ctx: Plugin.Context, store: Store, signal: AbortSignal) {
  for await (const event of ctx.event.subscribe({ types: ["session.renamed", "session.archived"], signal })) {
    if (signal.aborted) return;
    const { location, data } = event;
    if (
      location &&
      (location.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID)
    )
      continue;
    if (event.type !== "session.archived" && !tag(event.data.title)?.state) continue;
    await leave(store, data.sessionID, signal);
  }
}
