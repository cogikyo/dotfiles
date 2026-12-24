import type { Plugin } from "@opencode/plugin";
import { opened } from "../mail/store.ts";
import { parked, type Park } from "../sessions/park.ts";
import { activity } from "../sessions/query.ts";
import { eligible } from "../sessions/roles.ts";
import { askedQuestion } from "./guard.ts";

const ready = `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT s.id FROM session_v2 s JOIN tree ON s.parent_id = tree.id
  )
  SELECT 1 FROM session_v2 WHERE id = ?1 AND json_extract(metadata, '$.park.checkpoint') = ?2
    AND NOT EXISTS (SELECT 1 FROM session_message WHERE id = ?2)
    AND NOT EXISTS (SELECT 1 FROM session_v2 WHERE id IN tree
      AND (time_suspended IS NOT NULL OR time_busy > coalesce(time_idle, -1)))
    AND NOT EXISTS (SELECT 1 FROM session_v2 s WHERE s.id IN tree AND EXISTS (SELECT 1 FROM ${activity("s").inbox}))
    AND NOT EXISTS (SELECT 1 FROM job WHERE session_id IN tree)`;

export async function checkpoint(ctx: Plugin.Context, file: string, sessionID: string, park: Park) {
  const id = park.checkpoint;
  if (park.wake.kind === "wait" || !id?.startsWith(`msg_park_${sessionID}_`)) return;
  await ctx.session.wait({ sessionID });
  const safe = () => opened(file, (db) => !!db.query(ready).get(sessionID, id));
  if (!safe()) return;
  const { form } = ctx.session as typeof ctx.session & {
    form: { list(input: { sessionID: string }): Promise<readonly unknown[]> };
  };
  const [messages, forms, permissions] = await Promise.all([
    ctx.session.context({ sessionID }),
    form.list({ sessionID }),
    ctx.permission.list({ sessionID }),
  ]);
  if (forms.length || permissions.length || askedQuestion(messages)) return;
  if (!messages.some((message) => message.type === "assistant")) return;
  const current = await ctx.session.get({ sessionID });
  if (
    !eligible(current) ||
    current.revert ||
    current.outcome !== "succeeded" ||
    parked(current.metadata)?.checkpoint !== id ||
    !safe()
  )
    return;
  await ctx.session.compact({ sessionID, id, delivery: "queue" });
}
