import type { Plugin } from "@opencode/plugin";
import type { Database } from "bun:sqlite";
import { clearOfCards, reserve } from "../mail/admission.ts";
import { passive } from "../mail/consumer.ts";
import { opened } from "../mail/store.ts";
import { halted } from "../sessions/hold.ts";
import { activity } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { free } from "./guard.ts";

const quiet = (session: string) => {
  const { busy, suspended, compacting } = activity(session);
  return `${session}.idle_outcome = 'succeeded' AND NOT ${session}.doorbell
    AND NOT (${busy}) AND NOT (${suspended}) AND NOT (${compacting})
    AND ${session}.revert IS NULL AND ${session}.time_archived IS NULL AND json_type(${session}.metadata, '$.closed') IS NULL
    AND ${session}.id NOT GLOB 'ses_aut_*' AND json_type(${session}.metadata, '$.automation') IS NULL`;
};
// After a restart, OpenCode leaves these notices without starting a turn. Only job notices carry a job ID.
// Children and forks copy a parent's Code Mode marker, so it counts only when it names the session itself.
// CROSS JOIN keeps SQLite from visiting every session: the inbox is short, and its time has no index.
const unheard = (from: string, root = "") => `
  SELECT s.id AS sessionID, s.title, s.directory, s.workspace_id AS workspace, i.id AS notice,
    nullif(h.id, s.id) AS helper, h.title AS name
  FROM ${from}
  WHERE ${root} h.id = i.session_id AND s.id = coalesce(h.parent_id, h.id)
    AND i.time_created >= ?1 AND json_type(i.payload, '$.metadata.jobID') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id AND (${passive}) IS NOT TRUE)
    AND s.parent_id IS NULL AND ${quiet("s")} AND json_type(s.metadata, '$.park') IS NULL
    AND json_type(s.metadata, '$.parkAsk') IS NULL
    AND ${quiet("h")} AND h.metadata ->> '$.codemodeAgent.childID' IS NOT h.id
  ORDER BY i.time_created, i.enqueued_seq`;
const all = unheard("session_inbox i CROSS JOIN session_v2 h CROSS JOIN session_v2 s");
const one = unheard("session_v2 s CROSS JOIN session_inbox i CROSS JOIN session_v2 h", "s.id = ?2 AND");
const above = "SELECT coalesce(parent_id, id) AS id FROM session_v2 WHERE id = ?";

export type Root = { sessionID: string; directory: string; workspace: string | null };
type Unheard = Root & { title: string | null; notice: string; helper: string | null; name: string | null };

declare global {
  var reviveTold: Set<string> | undefined;
}
// Helpers keep their notices unread, so this must outlive a plugin reload.
const told = (globalThis.reviveTold ??= new Set());

function visible(title: string | null) {
  const marked = tag(title ?? undefined);
  return !marked?.state && !marked?.flags.includes("refusals");
}

function search(db: Database, root?: string) {
  const rows = root
    ? db.query<Unheard, [number, string]>(one).all(performance.timeOrigin, root)
    : db.query<Unheard, [number]>(all).all(performance.timeOrigin);
  return rows.filter(
    ({ sessionID, title, notice, name }) =>
      !told.has(notice) && visible(title) && visible(name) && !halted(db, sessionID),
  );
}

const roots = (rows: Unheard[]): Root[] => [...new Map(rows.map((row) => [row.sessionID, row])).values()];

export const waiting = (file: string, root?: string) => opened(file, (db) => roots(search(db, root)));

export const ended = (file: string, sessionID: string) =>
  opened(file, (db) => {
    const root = db.query<{ id: string }, [string]>(above).get(sessionID);
    return root ? roots(search(db, root.id)) : [];
  });

function text(rows: Unheard[]) {
  const helpers = new Map(rows.flatMap(({ helper, name }) => (helper ? [[helper, name] as const] : [])));
  const own = rows.some(({ helper }) => !helper);
  return [
    ...(own
      ? [
          "The server restarted while this session was idle, and a background job ended without a turn to tell you. Its notice says how it ended.",
        ]
      : []),
    ...(helpers.size
      ? [
          "A server restart ended a background job in each idle helper listed here, without a turn to tell it or you:",
          ...[...helpers].map(([id, name]) => `- ${JSON.stringify(name ?? "Untitled")} (${id})`),
          "Each helper's notice stays unread in its own inbox until the helper next runs.",
        ]
      : []),
    "Check what each job finished before you rely on it, and correct anything you said about it still running. Start it again only if the work is still wanted and approved. This notice authorizes nothing.",
  ].join("\n");
}

/** Only the session's own folder can see its permission prompts, so `ctx` must belong to it. */
export async function tell(ctx: Plugin.Context, file: string, sessionID: string) {
  const release = reserve(file, sessionID);
  if (!release) return;
  try {
    if (!(await free(ctx, file, sessionID))) return;
    const rows = opened(file, (db) => (clearOfCards(db, sessionID, "tree") ? search(db, sessionID) : []));
    const latest = rows.at(-1);
    if (!latest) return;
    const { notice } = latest;
    await ctx.session.synthetic({
      sessionID,
      // OpenCode never wakes a session twice for one ID, so trying again after an error is safe.
      id: `msg_revive_${notice}`,
      text: text(rows),
      description: "A background job ended in a restart",
      metadata: { source: "revive", notice },
    });
    for (const row of rows) told.add(row.notice);
  } finally {
    release();
  }
}
