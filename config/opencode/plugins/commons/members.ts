import type { Plugin } from "@opencode/plugin";
import type { Database } from "bun:sqlite";
import { opened } from "../mail/store.ts";
import { tag } from "../sessions/tags.ts";
import { active, append, change, inspect, memberships, type Store } from "./events.ts";
import type { Space } from "./policy.ts";
import { live, people, project } from "./topics.ts";

function topic(db: Database, host: Database, space: Space, name: string) {
  const events = active(db, space, name);
  return project(events, people(host, events));
}

export function requireTopic(file: string, host: Database, space: Space, name: string) {
  let found;
  try {
    found = inspect(file, (db) => topic(db, host, space, name));
  } catch {
    throw new Error("mail: couldn't check the topic. Omit topic to send without it.");
  }
  if (!found || !live(found, Date.now()))
    throw new Error(`mail: "${name}" isn't open in this space. Check board({}) or omit topic.`);
}

export function join(file: string, space: Space, name: string, letter: { from: string; to: string; id: string }) {
  change(file, (db) => {
    const current = opened(file, (host) => topic(db, host, space, name));
    if (!current || !live(current, Date.now())) throw new Error("mail: topic no longer open");
    const stamp = { space, topic: name, at: Date.now() };
    for (const session of [letter.from, letter.to])
      if (!current.members.has(session))
        append(db, { ...stamp, session, kind: "join", data: { why: "mail", ref: letter.id } });
  });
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
      const session = data.sessionID;
      change(store.file, (db) => {
        for (const { space, topic: name } of memberships(db, session))
          append(db, { space, topic: name, session, at: Date.now(), kind: "leave", data: { why: "closed" } });
      });
    } catch (error) {
      console.error("commons: leave failed", error instanceof Error ? error.name : "unknown");
    }
  }
}
