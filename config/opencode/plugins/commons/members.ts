import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import type { Database } from "bun:sqlite";
import { opened } from "../mail/store.ts";
import { tag } from "../sessions/tags.ts";
import { subscriptions } from "./controls.ts";
import { active, append, change, inspect, memberships, pulse, type Store, type Stored } from "./events.ts";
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
}

export function requireTopic(file: string, host: Database, space: Space, name: string) {
  requireOpen(file, host, { space, topic: name }, "mail");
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

export async function watch(ctx: Plugin.Context, store: Store, signal: AbortSignal) {
  for await (const event of ctx.event.subscribe({ types: ["session.renamed"], signal })) {
    if (signal.aborted) return;
    const { location, data } = event;
    if (
      location &&
      (location.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID)
    )
      continue;
    if (!tag(data.title)?.state) continue;
    try {
      await store.prepare();
      change(store.file, (db) => close(db, data.sessionID));
    } catch (error) {
      console.error("commons: leave failed", error instanceof Error ? error.name : "unknown");
    }
  }
}
