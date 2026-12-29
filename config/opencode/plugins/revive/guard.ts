import type { SessionExecutionFailed, SessionStepEnded } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { Goal } from "@opencode/schema/goal";
import { Schema } from "effect";
import { loginRequired, refreshLimited } from "../anthropic/credentials.ts";
import { all } from "../anthropic/pool.ts";
import { opened } from "../mail/store.ts";
import { frozen } from "../sessions/hold.ts";
import { content, list } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { parse } from "../workflow/parse.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { ready } from "../workflow/state.ts";

export const Failure = Schema.Struct({
  sessionID: Schema.String,
  idle: Schema.String,
  seq: Schema.Int,
  at: Schema.Int,
});
export type Failure = typeof Failure.Type;

const providers = list(["openai", ...all.map(({ id }) => id)]);
const completed = `
  SELECT time_created AS started, json_extract(data, '$.model.providerID') AS providerID FROM session_message
  WHERE id = ?1 AND session_id = ?2 AND type = 'assistant'
    AND json_extract(data, '$.model.providerID') IN (${providers})
    AND time_created <= ?3 AND json_extract(data, '$.time.completed') = ?3 AND json_extract(data, '$.error') IS NULL
    AND json_extract(data, '$.finish') = ?4`;

export function started(file: string, { data, created }: SessionStepEnded) {
  if (data.finish !== "stop" && data.finish !== "tool-calls" && data.finish !== "length") return;
  return opened(file, (db) =>
    db
      .query<{ started: number; providerID: string }, [string, string, number, string]>(completed)
      .get(data.assistantMessageID, data.sessionID, created, data.finish),
  );
}

const safe = `
  WITH RECURSIVE lineage(id, fork, parent, title) AS (
    SELECT id, fork_session_id, parent_id, title FROM session_v2 WHERE id = ?1
    UNION SELECT s.id, s.fork_session_id, s.parent_id, s.title FROM session_v2 s JOIN lineage ON s.id IN (lineage.fork, lineage.parent)
  ), family(id) AS (
    SELECT ?1 UNION SELECT s.id FROM session_v2 s JOIN family ON s.parent_id = family.id
  ), turn AS (
    SELECT id, type, seq, data FROM session_message WHERE session_id = ?1 AND seq < ?2
      AND seq > coalesce((SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type = 'idle' AND seq < ?2), -1)
  )
  SELECT s.title, s.model, json_extract(s.model, '$.id') AS modelID, s.directory, s.workspace_id AS workspace
  FROM session_v2 s JOIN session_message i ON i.session_id = s.id AND i.seq = ?2
  WHERE s.id = ?1 AND s.parent_id IS NULL AND (s.agent = 'collab' OR s.agent IS NULL)
    AND ((s.agent = 'collab' AND json_extract(i.data, '$.error.type') IN ('provider.auth', 'provider.rate-limit'))
      OR EXISTS (SELECT 1 FROM turn WHERE type = 'assistant' AND json_extract(data, '$.error') IS NOT NULL))
    AND json_extract(s.model, '$.providerID') IN (${providers}) AND length(json_extract(s.model, '$.id')) > 0
    AND s.time_archived IS NULL AND s.revert IS NULL AND s.idle_outcome = 'failed'
    AND s.time_busy IS NOT NULL AND s.time_idle >= ?4
    AND json_extract(s.metadata, '$.closed') IS NULL AND json_extract(s.metadata, '$.park') IS NULL
    AND json_extract(s.metadata, '$.automation') IS NULL
    AND NOT EXISTS (SELECT 1 FROM lineage WHERE title GLOB '[[]*REFUSALS*] *')
    AND NOT EXISTS (SELECT 1 FROM family f JOIN session_v2 c ON c.id = f.id
      WHERE c.time_suspended IS NOT NULL OR c.time_compacting IS NOT NULL OR c.time_busy > coalesce(c.time_idle, -1)
        OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id = f.id))
    AND i.id = ?3 AND i.type = 'idle' AND i.time_created = ?4 AND json_extract(i.data, '$.outcome') = 'failed'
    AND CASE WHEN json_extract(s.model, '$.providerID') = 'openai' THEN
      json_extract(i.data, '$.error.type') IN ('provider.auth', 'provider.unknown', 'provider.invalid-request')
      AND coalesce(json_extract(i.data, '$.error.status'), 401) = 401
    ELSE (json_extract(i.data, '$.error.type') = 'provider.auth' AND json_extract(i.data, '$.error.status') = 401
        AND instr(json_extract(i.data, '$.error.message'), ?8) > 0)
      OR (json_extract(i.data, '$.error.type') = 'provider.rate-limit' AND json_extract(i.data, '$.error.status') = 429
        AND json_extract(i.data, '$.error.message') = ?9)
    END
    AND (?5 IS NULL OR (json_extract(i.data, '$.error.message') = ?5 AND json_extract(i.data, '$.error.status') IS ?6
      AND json_extract(i.data, '$.error.type') = ?7))
    AND i.seq = (SELECT max(seq) FROM session_message WHERE session_id = ?1)
    AND EXISTS (SELECT 1 FROM turn WHERE type IN ('user', 'synthetic'))
    AND NOT EXISTS (SELECT 1 FROM turn WHERE json_extract(data, '$.metadata.automation') IS NOT NULL
      OR json_extract(data, '$.metadata.source') IN ('revive', 'goal')
      OR (json_extract(data, '$.metadata.source') = 'question' AND json_extract(data, '$.metadata.state') IS NOT 'answered')
      OR (type IN ('compaction', 'shell', 'location-switched', 'model-switched', 'agent-switched')
        AND seq > (SELECT min(seq) FROM turn WHERE type IN ('user', 'synthetic'))))
    AND NOT EXISTS (SELECT 1 FROM turn a WHERE a.type = 'assistant' AND (
      json_extract(a.data, '$.agent') IS NOT 'collab'
      OR json_extract(a.data, '$.model.providerID') IS NOT json_extract(s.model, '$.providerID')
      OR json_extract(a.data, '$.model.id') IS NOT json_extract(s.model, '$.id')
      OR coalesce(json_extract(a.data, '$.model.variant'), 'default') != coalesce(json_extract(s.model, '$.variant'), 'default')
      OR json_extract(a.data, '$.time.completed') IS NULL
      OR (json_extract(a.data, '$.error') IS NOT NULL AND (
        a.seq != (SELECT max(seq) FROM turn)
        OR json_extract(a.data, '$.error.type') IS NOT json_extract(i.data, '$.error.type')
        OR json_extract(a.data, '$.error.status') IS NOT json_extract(i.data, '$.error.status')
        OR json_extract(a.data, '$.error.message') IS NOT json_extract(i.data, '$.error.message')
        OR json_array_length(a.data, '$.snapshot.files') > 0))
      OR EXISTS (SELECT 1 FROM json_each(${content("a")}) p WHERE
        (json_extract(a.data, '$.error') IS NOT NULL AND json_extract(p.value, '$.type') IS NOT 'reasoning')
        OR (json_extract(p.value, '$.type') = 'tool' AND (
          (json_extract(p.value, '$.state.status') IS NOT 'completed' AND NOT (
            json_extract(p.value, '$.state.status') IS 'error'
            AND json_extract(p.value, '$.state.error.type') IS 'tool.execution'
            AND coalesce(json_extract(p.value, '$.name'), '') IN ('read', 'glob', 'grep', 'mcp_opencode_read', 'mcp_opencode_glob', 'mcp_opencode_grep')))
          OR (json_extract(p.value, '$.name') IN ('approve', 'mcp_opencode_approve')
            AND coalesce(json_extract(p.value, '$.state.metadata.outcome'), json_extract(p.value, '$.native.metadata.outcome')) IS NOT 'done')
          OR json_extract(p.value, '$.name') IN ('question', 'mcp_opencode_question')
          OR json_extract(p.value, '$.state.metadata.choice') = 'manual'
          OR json_extract(p.value, '$.native.metadata.choice') = 'manual'
          OR json_extract(p.value, '$.state.metadata.outcome') IN ('denied', 'abandoned'))))
    ))`;

type Owner = { title: string | null; model: string; modelID: string; directory: string; workspace: string | null };

export function inspect(
  file: string,
  { sessionID, seq, idle, at }: Failure,
  error?: SessionExecutionFailed["data"]["error"],
) {
  if (sessionID.startsWith("ses_aut_")) return;
  const row = opened(file, (db) =>
    db
      .query<Owner, [string, number, string, number, string | null, number | null, string | null, string, string]>(safe)
      .get(
        sessionID,
        seq,
        idle,
        at,
        error?.message ?? null,
        error?.status ?? null,
        error?.type ?? null,
        loginRequired,
        refreshLimited,
      ),
  );
  if (!row) return;
  const marked = tag(row.title ?? undefined);
  if (!marked?.state && !marked?.flags.includes("refusals")) return row;
}

const stored = "SELECT metadata FROM session_v2 WHERE id = ?";

export async function free(ctx: Plugin.Context, file: string, sessionID: string) {
  const [pending, permissions, { flow, snoozing }, goal] = await Promise.all([
    ctx.session.form.list({ sessionID }),
    ctx.permission.list({ sessionID }),
    ctx.rpc(workflow).state({ sessionID }),
    ctx.rpc(Goal.Definition).get({ sessionID }),
  ]);
  if (pending.length || permissions.length || goal?.status === "paused" || goal?.status === "active") return false;
  if (snoozing) return false;
  const row = opened(file, (db) => db.query<{ metadata: string | null }, [string]>(stored).get(sessionID));
  if (frozen(file, { id: sessionID, metadata: row?.metadata ? JSON.parse(row.metadata) : undefined })) return false;
  if (!flow) return true;
  const { steps, errors } = parse(flow.source);
  const open = ready(flow, steps);
  return !errors.length && !steps.some((step) => step.owner.kind === "you" && open.includes(step.n));
}
