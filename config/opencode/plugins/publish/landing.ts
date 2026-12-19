import type { Plugin } from "@opencode/plugin/effect";
import { Deferred, Effect, Schema } from "effect";
import { approve, inspect, status } from "../guard/release.ts";
import { opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { authorized, here } from "./history.ts";
import { interrupted, type ledger } from "./ledger.ts";
import type { Decision } from "./offer.ts";
import type { Entry } from "./pending.ts";

export const drift = Effect.fn("publish.drift")(function* (entry: Entry) {
  if (!entry.local) return;
  const refs = yield* inspect(entry.local);
  if (refs !== "same") return refs === "unknown" || refs === "tip" ? ("unknown" as const) : ("refs" as const);
});

export function approved(entry: Entry, decisions?: Decision[]) {
  const local = entry.local;
  return local && decisions?.[local.index].kind === "approved" ? local : undefined;
}

export function grantFor(
  records: ReturnType<typeof ledger>,
  entry: Entry,
  formID: string,
  local: NonNullable<Entry["local"]>,
) {
  return approve(entry.context.sessionID, formID, local, {
    active: () => authorized(entry, formID),
    claim: (attempt) => records.update(entry, (row) => (row.local ? { state: "landing", attempt } : row)),
  });
}

export function revoke(entry: Entry) {
  if (entry.grant?.approval.attempt) return;
  entry.grant?.close();
  entry.grant = undefined;
}

export const untilSpent = Effect.fn("publish.untilSpent")(function* (
  ctx: Plugin.Context,
  entry: Entry,
  grant: NonNullable<Entry["grant"]>,
) {
  const moved = Effect.gen(function* () {
    do yield* Effect.sleep("15 seconds");
    while (!(yield* drift(entry)));
  });
  const idle = ctx.session.wait({ sessionID: entry.context.sessionID });
  yield* Effect.raceFirst(grant.wait, Effect.raceFirst(idle, moved));
});

const receipt = `
  SELECT s.time_busy > coalesce(s.time_idle, 0) AS busy, m.seq,
    p.value ->> '$.state.status' AS status, p.value ->> '$.state.metadata' AS meta,
    (SELECT status FROM job WHERE session_id = s.id AND kind = 'shell' AND recovery ->> '$.command' = ?4
      AND recovery ->> '$.shellID' = coalesce(?5, p.value ->> '$.state.metadata.shellID', recovery ->> '$.shellID')
      ORDER BY status = 'running' DESC LIMIT 1) AS job
  FROM session_v2 s LEFT JOIN session_message m ON m.session_id = s.id AND m.id = ?2 AND m.type = 'assistant'
  LEFT JOIN json_each(${content("m")}) p ON p.value ->> '$.name' = 'shell' AND p.value ->> '$.id' = ?3
    AND p.value ->> '$.state.input.command' = ?4
  WHERE s.id = ?1`;

type Evidence = { busy: number; job: string | null; seq: number; status?: string; meta?: string };

const notification = `
  SELECT data -> '$.metadata' AS meta FROM session_message
    WHERE session_id = ?1 AND seq > ?4 AND type = 'synthetic' AND data ->> '$.metadata.source' = 'shell'
      AND data ->> '$.metadata.shellID' = ?2 AND data ->> '$.description' = ?3
  UNION ALL SELECT payload -> '$.metadata' FROM session_inbox
    WHERE session_id = ?1 AND type = 'synthetic' AND payload ->> '$.metadata.source' = 'shell'
      AND payload ->> '$.metadata.shellID' = ?2 AND payload ->> '$.description' = ?3`;

const background = Schema.is(Schema.Struct({ status: Schema.Literal("running"), shellID: Schema.NonEmptyString }));

function notified(notes: { meta: string }[], job: string | null) {
  if (!notes.length && job) return job === "running" ? undefined : "notifying";
  if (notes.length !== 1) return "unknown";
  const info = JSON.parse(notes[0].meta);
  if (info.state === "error" || info.state === "cancelled") return "failed";
  return status({ ...info, status: info.state });
}

function evidence(entry: Entry, approval: NonNullable<Entry["grant"]>["approval"]) {
  const { sessionID, attempt, command } = approval;
  if (!attempt) return "unknown";
  return opened(entry.file, (db) => {
    const stored = db
      .query<Evidence, [string, string, string, string, string | null]>(receipt)
      .get(sessionID, attempt.messageID, attempt.callID, command, approval.shellID ?? null);
    if (!stored) return "unknown";
    if (stored.status === "error") return "failed";
    if (stored.status !== "completed") return stored.busy || stored.job === "running" ? undefined : "unknown";
    const meta = JSON.parse(stored.meta ?? "null");
    if (!background(meta)) return approval.shellID ? "unknown" : status(meta);
    if (approval.shellID && approval.shellID !== meta.shellID) return "unknown";
    const notes = db
      .query<{ meta: string }, [string, string, string, number]>(notification)
      .all(sessionID, meta.shellID, command, stored.seq);
    return notified(notes, stored.job);
  });
}

const result = Effect.fn("publish.receipt")(function* (entry: Entry, grant: NonNullable<Entry["grant"]>) {
  const { approval } = grant;
  if (!approval.attempt) return;
  let pending = 0;
  while (!approval.result) {
    if (approval.shellID || pending) yield* Effect.sleep("1 second");
    else yield* Effect.raceFirst(grant.wait, Effect.sleep("15 seconds"));
    if (approval.result) break;
    const outcome = evidence(entry, approval);
    if (outcome === "notifying") {
      if (++pending > 5) return "unknown";
    } else if (outcome) return outcome;
  }
  return approval.result;
});

const safe = `
  SELECT 1 FROM session_message n WHERE n.session_id = ?1 AND n.type = 'synthetic'
    AND n.data ->> '$.metadata.source' = 'publish' AND n.data ->> '$.metadata.formID' = ?2
    AND n.data ->> '$.metadata.callID' = ?3 AND n.data ->> '$.metadata.state' = 'answered'
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1)
    AND NOT EXISTS (SELECT 1 FROM session_message i WHERE i.session_id = ?1 AND i.seq > n.seq AND
      (i.type IN ('user', 'synthetic', 'location-switched', 'compaction') OR
        (i.type = 'assistant' AND EXISTS (SELECT 1 FROM json_each(${content("i")}) p
          WHERE p.value ->> '$.name' IN ('publish', 'question', 'questions', 'workflow', 'done', 'session_park')))))`;

function reportable(entry: Entry, formID: string) {
  return (
    !Deferred.isDoneUnsafe(entry.stop) &&
    here(entry) &&
    opened(entry.file, (db) => !!db.query(safe).get(entry.context.sessionID, formID, entry.context.id))
  );
}

function disposition(
  refs: Effect.Success<ReturnType<typeof inspect>>,
  outcome: Effect.Success<ReturnType<typeof result>>,
) {
  if (refs === "tip") return outcome === "success" ? "landed" : "unknown";
  if (refs === "unknown") return "unknown";
  if (refs !== "same") return "refs";
  if (!outcome) return "unused";
  return outcome === "failed" ? "failed" : "unknown";
}

export const conclude = Effect.fn("publish.conclude")(function* (
  ctx: Plugin.Context,
  records: ReturnType<typeof ledger>,
  entry: Entry,
  grant: NonNullable<Entry["grant"]>,
) {
  const { approval } = grant;
  const { sessionID } = entry.context;
  if (!approval.attempt) grant.close();
  const outcome = yield* result(entry, grant).pipe(Effect.ensuring(Effect.sync(grant.close)));
  const verified = disposition(yield* inspect(approval.local), outcome);
  const reason = verified === "unused" && entry.reason === "reload" ? "reload" : verified;
  if (reason === "landed") return yield* records.concluded(entry, { state: "landed" });
  yield* records.concluded(entry, interrupted(reason));
  if (!entry.form || !reportable(entry, entry.form.id)) return;
  const { branch, tip } = approval.local;
  const unused = reason === "unused";
  yield* ctx.session
    .synthetic({
      sessionID,
      description: unused ? "Local landing not attempted" : "Local landing not confirmed",
      text: `${unused ? "No matching attempt was claimed" : "The landing could not be confirmed"} for ${branch} at ${tip}. The approval from ${entry.form.id} is spent. Do not run or repeat that command. Verify master and the topic before continuing; do not automatically re-offer.`,
      resume: false,
      metadata: {
        source: "publish",
        state: unused ? "unused" : "unknown",
        formID: entry.form.id,
        callID: entry.context.id,
      },
    })
    .pipe(Effect.catchCause((cause) => Effect.logError("publish: landing notice failed", cause)));
});
