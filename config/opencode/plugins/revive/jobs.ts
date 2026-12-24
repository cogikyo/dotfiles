import type { Plugin } from "@opencode/plugin";
import { reserve } from "../mail/admission.ts";
import { opened } from "../mail/store.ts";
import { halted } from "../sessions/hold.ts";
import { activity } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { free } from "./guard.ts";

const text = [
  "A server restart cut off a background job while this session was idle, and its notice was waiting here.",
  "Check what the job finished before you rely on it, and correct anything you said about it still running.",
  "Start it again only if the work is still wanted and approved. This notice authorizes nothing.",
].join(" ");

const { busy, suspended, compacting } = activity("s");
// After a restart, OpenCode leaves these notices without starting a turn. Only job notices carry a job ID.
const unheard = `
  SELECT s.id AS sessionID, s.title, i.id AS notice, max(i.enqueued_seq)
  FROM session_inbox i JOIN session_v2 s ON s.id = i.session_id
  WHERE i.type = 'synthetic' AND i.wake_on_restart = 0 AND i.time_created >= ?1
    AND json_type(i.payload, '$.metadata.jobID') IS NOT NULL
    AND s.parent_id IS NULL AND s.idle_outcome = 'succeeded' AND NOT s.doorbell
    AND NOT (${busy}) AND NOT (${suspended}) AND NOT (${compacting}) AND s.revert IS NULL AND s.time_archived IS NULL
    AND json_type(s.metadata, '$.closed') IS NULL AND json_type(s.metadata, '$.park') IS NULL
    AND json_type(s.metadata, '$.parkAsk') IS NULL AND json_type(s.metadata, '$.automation') IS NULL
  GROUP BY s.id`;
type Unheard = { sessionID: string; title: string | null; notice: string };

const waiting = (file: string) =>
  opened(file, (db) =>
    db
      .query<Unheard, [number]>(unheard)
      .all(performance.timeOrigin)
      .filter(({ sessionID, title }) => {
        const marked = tag(title ?? undefined);
        return !marked?.state && !marked?.flags.includes("refusals") && !halted(db, sessionID);
      }),
  );

async function tell(ctx: Plugin.Context, file: string, { sessionID, notice }: Unheard) {
  if (!(await free(ctx, file, sessionID))) return;
  const release = reserve(file, sessionID);
  if (!release) return;
  try {
    if (!waiting(file).some((item) => item.notice === notice)) return;
    await ctx.session.synthetic({
      sessionID,
      // OpenCode never wakes a session twice for one ID, so each job gets at most one turn.
      id: `msg_revive_${notice}`,
      text,
      description: "Restart stopped a background job",
      metadata: { source: "revive", notice },
    });
  } finally {
    release();
  }
}

export async function report(ctx: Plugin.Context, file: string, fail: () => void) {
  await Promise.all(waiting(file).map((item) => tell(ctx, file, item).catch(fail)));
}
