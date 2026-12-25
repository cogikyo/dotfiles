import type { Plugin } from "@opencode/plugin";
import type { Database } from "bun:sqlite";
import { clearOfCards, reserve } from "../mail/admission.ts";
import { passive } from "../mail/consumer.ts";
import { opened } from "../mail/store.ts";
import { halted } from "../sessions/hold.ts";
import { activity } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { free } from "./guard.ts";

const text = [
  "The server restarted while this session was idle, and a background job ended without a turn to tell you.",
  "Its notice says how it ended. Check what the job finished before you rely on it, and correct anything you said about it still running.",
  "Start it again only if the work is still wanted and approved. This notice authorizes nothing.",
].join(" ");

const { busy, suspended, compacting } = activity("s");
// After a restart, OpenCode leaves these notices without starting a turn. Only job notices carry a job ID.
// CROSS JOIN keeps SQLite from visiting every session: the inbox is short, and its time has no index.
const unheard = (session = "") => `
  SELECT s.id AS sessionID, s.title, s.directory, s.workspace_id AS workspace, i.id AS notice, max(i.enqueued_seq)
  FROM session_inbox i CROSS JOIN session_v2 s ON s.id = i.session_id
  WHERE ${session} i.time_created >= ?1 AND json_type(i.payload, '$.metadata.jobID') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id AND (${passive}) IS NOT TRUE)
    AND s.parent_id IS NULL AND s.idle_outcome = 'succeeded'
    AND NOT (${busy}) AND NOT (${suspended}) AND NOT (${compacting}) AND s.revert IS NULL AND s.time_archived IS NULL
    AND json_type(s.metadata, '$.closed') IS NULL AND json_type(s.metadata, '$.park') IS NULL
    AND json_type(s.metadata, '$.parkAsk') IS NULL AND json_type(s.metadata, '$.automation') IS NULL
  GROUP BY s.id`;
const all = unheard();
const one = unheard("i.session_id = ?2 AND");
export type Unheard = {
  sessionID: string;
  title: string | null;
  directory: string;
  workspace: string | null;
  notice: string;
};

function search(db: Database, sessionID?: string) {
  const rows = sessionID
    ? db.query<Unheard, [number, string]>(one).all(performance.timeOrigin, sessionID)
    : db.query<Unheard, [number]>(all).all(performance.timeOrigin);
  return rows.filter((row) => {
    const marked = tag(row.title ?? undefined);
    return !marked?.state && !marked?.flags.includes("refusals") && !halted(db, row.sessionID);
  });
}

export const waiting = (file: string, sessionID?: string) => opened(file, (db) => search(db, sessionID));

/** Only the session's own folder can see its permission prompts, so `ctx` must belong to it. */
export async function tell(ctx: Plugin.Context, file: string, { sessionID, notice }: Unheard) {
  const release = reserve(file, sessionID);
  if (!release) return;
  try {
    if (!(await free(ctx, file, sessionID))) return;
    const still = (db: Database) =>
      clearOfCards(db, sessionID) && search(db, sessionID).some((item) => item.notice === notice);
    if (!opened(file, still)) return;
    await ctx.session.synthetic({
      sessionID,
      // OpenCode never wakes a session twice for one ID, so each job gets at most one turn.
      id: `msg_revive_${notice}`,
      text,
      description: "A background job ended in a restart",
      metadata: { source: "revive", notice },
    });
  } finally {
    release();
  }
}
