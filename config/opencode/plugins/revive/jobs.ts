import type { Plugin } from "@opencode/plugin";
import { clearOfCards, reserve } from "../mail/admission.ts";
import { passive } from "../mail/consumer.ts";
import { opened } from "../mail/store.ts";
import { halted } from "../sessions/hold.ts";
import { activity } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { forms, free } from "./guard.ts";

const text = [
  "The server restarted while this session was idle, and a background job ended without a turn to tell you.",
  "Its notice says how it ended. Check what the job finished before you rely on it, and correct anything you said about it still running.",
  "Start it again only if the work is still wanted and approved. This notice authorizes nothing.",
].join(" ");

const { busy, suspended, compacting } = activity("s");
// After a restart, OpenCode leaves these notices without starting a turn. Only job notices carry a job ID.
const unheard = `
  SELECT s.id AS sessionID, s.title, s.directory, s.workspace_id AS workspace, i.id AS notice, max(i.enqueued_seq)
  FROM session_inbox i JOIN session_v2 s ON s.id = i.session_id
  WHERE json_type(i.payload, '$.metadata.jobID') IS NOT NULL AND i.time_created >= ?1
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id AND (${passive}) IS NOT TRUE)
    AND s.parent_id IS NULL AND s.idle_outcome = 'succeeded'
    AND NOT (${busy}) AND NOT (${suspended}) AND NOT (${compacting}) AND s.revert IS NULL AND s.time_archived IS NULL
    AND json_type(s.metadata, '$.closed') IS NULL AND json_type(s.metadata, '$.park') IS NULL
    AND json_type(s.metadata, '$.parkAsk') IS NULL AND json_type(s.metadata, '$.automation') IS NULL
  GROUP BY s.id`;
type Unheard = { sessionID: string; title: string | null; directory: string; workspace: string | null; notice: string };

const waiting = (file: string) =>
  opened(file, (db) =>
    db
      .query<Unheard, [number]>(unheard)
      .all(performance.timeOrigin)
      .filter(({ sessionID, title }) => {
        const marked = tag(title ?? undefined);
        return (
          !marked?.state && !marked?.flags.includes("refusals") && !halted(db, sessionID) && clearOfCards(db, sessionID)
        );
      }),
  );

async function tell(ctx: Plugin.Context, file: string, { sessionID, notice }: Unheard) {
  const release = reserve(file, sessionID);
  if (!release) return;
  try {
    if (!(await free(ctx, file, sessionID))) return;
    if (!waiting(file).some((item) => item.notice === notice)) return;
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

const loaded = new Set<string>();

// Only a session's own folder can see its permission prompts, so other folders just load it, once per notice.
async function load(ctx: Plugin.Context, { sessionID, notice }: Unheard) {
  if (loaded.has(notice)) return;
  loaded.add(notice);
  await forms(ctx, sessionID);
}

export async function report(ctx: Plugin.Context, file: string, fail: () => void) {
  const { directory, workspaceID } = ctx.location;
  const here = (item: Unheard) => item.directory === directory && item.workspace === (workspaceID ?? null);
  await Promise.all(waiting(file).map((item) => (here(item) ? tell(ctx, file, item) : load(ctx, item)).catch(fail)));
}
