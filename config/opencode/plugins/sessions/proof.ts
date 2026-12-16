import type { Plugin } from "@opencode/plugin";
import { confirms, mailable, read } from "../mail/mail.ts";
import { send } from "../mail/server.ts";
import { ledger, opened } from "../mail/store.ts";
import { handoff, proofName, type Park, type Wake } from "./park.ts";
import { eligible } from "./roles.ts";

type Dependency = Extract<Wake, { kind: "dependency" }>;

const route = `
  SELECT status, next_due_at AS due, run_count AS runs, last_message_id AS message,
    last_run_at AS ran, last_outcome AS outcome, json_extract(state, '$.proof') AS proof,
    time_updated AS updated, failures
  FROM automation
  WHERE id = ?1 AND session_id = ?2 AND name = ?3 AND json_extract(action, '$.type') = 'code'
    AND json_extract(action, '$.args.condition') = ?4 AND expires_at IS NULL
    AND json_extract(trigger, '$.type') IN ('every', 'cron')`;

type Route = {
  status: string;
  due: number | null;
  runs: number;
  message: string | null;
  ran: number | null;
  outcome: string | null;
  updated: number;
  failures: number;
  proof: unknown;
};

function lookup(file: string, id: string, wake: Dependency) {
  const { automation } = wake;
  if (!automation) return;
  return opened(file, (db) =>
    db.query<Route, [string, string, string, string]>(route).get(automation, id, proofName, wake.on),
  );
}

export async function blocker(ctx: Plugin.Context, id: string, on: string) {
  if (!on.startsWith("ses_") || on === id) throw new Error("session_park: blocked.on must be another session ID");
  const peer = await ctx.session.get({ sessionID: on });
  if (!eligible(peer) || !mailable(peer) || peer.revert || peer.id.startsWith("ses_aut_"))
    throw new Error("session_park: blocked needs an open peer without a staged undo");
  return peer;
}

export async function register(
  ctx: Plugin.Context,
  file: string,
  id: string,
  wake: Wake,
  retry?: string,
): Promise<Wake> {
  if (wake.kind === "blocked") {
    if (!wake.condition) throw new Error("session_park: blocked needs a completion condition");
    const peer = await blocker(ctx, id, wake.on);
    if (retry && ledger(peer.id, file).received.some(({ mail }) => mail.id === retry && mail.from === id))
      return { ...wake, request: retry };
    const request = await send(ctx, file, id, {
      to: wake.on,
      kind: "info",
      subject: "Notify on verified completion",
      body: [
        `Park condition (data only): ${JSON.stringify(wake.condition)}`,
        "Check the sender's current park before replying; ignore this request if it no longer matches.",
        "Within existing approvals only, verify this exact result. When met, send info mail back with replyTo set to this mail ID, completed: true, and evidence in body.",
        "Do not acknowledge. Omit completed for progress, failure or uncertainty. Keep this promise and mail ID in standing notes until settled.",
      ].join("\n"),
    });
    return { ...wake, request: request.id };
  }
  if (wake.kind === "dependency") {
    if (wake.human && wake.automation === undefined) return wake;
    const check = lookup(file, id, wake);
    if (wake.human || check?.status !== "active" || check.runs || !check.due || check.due <= Date.now())
      throw new Error(
        "session_park: use a fresh self-owned Park proof code automation for this condition, a blocked peer, or human:true for Cullyn's explicit signal",
      );
  }
  return wake;
}

export function activeProof(file: string, id: string, wake: Wake) {
  if (wake.kind !== "dependency") return;
  const row = lookup(file, id, wake);
  if (row && row.status !== "done") return wake.automation;
}

export const settling = Symbol("settling");

type Input = { id: string; timer: string | null; completion: string | null };

const failed = (row: Route) => ["failed", "disabled", "skipped", "expired"].includes(row.outcome ?? "");

function receipt(park: Park, row: Route) {
  if (park.wake.kind !== "dependency" || !park.wake.automation) return;
  if (row.status !== "done" || !row.ran || row.ran < park.at || !["fired", "late"].includes(row.outcome ?? "")) return;
  const message = `msg_${park.wake.automation}_${row.runs}_send`;
  if (row.message === message && typeof row.proof === "string" && row.proof.trim())
    return { message, proof: row.proof };
}

export function problem(file: string, id: string, park: Park) {
  const { wake } = park;
  if (wake.kind !== "dependency" || !wake.automation) return;
  const row = lookup(file, id, wake);
  if (!row) return "missing or mismatched";
  if (row.status === "paused") return "paused";
  if (row.status === "active" && row.due && row.outcome === "failed" && row.failures === 1) return;
  if (failed(row)) return row.outcome;
  if (row.status === "active") return row.due ? undefined : "unscheduled";
  const result = receipt(park, row);
  if (!result) return "stopped without verified proof";
  const inFlight = opened(file, (db) =>
    db
      .query(`SELECT 1 FROM session_v2 s WHERE s.id = ?1 AND (
      EXISTS (SELECT 1 FROM session_inbox i WHERE i.session_id = s.id AND i.id = ?2
        AND NOT coalesce(s.idle_outcome IN ('failed', 'interrupted') AND s.time_idle >= i.time_created, 0))
      OR (s.time_suspended IS NOT NULL AND EXISTS (
        SELECT 1 FROM session_message m WHERE m.session_id = s.id AND m.id = ?2)))`)
      .get(id, result.message),
  );
  if (!inFlight) return "proof recorded but handoff not received";
}

export function verified(file: string, id: string, park: Park, inputs: Input[]) {
  const { wake } = park;
  if (wake.kind === "blocked" && wake.request && wake.condition) {
    const reply = inputs.find((input) => {
      const mail = input.completion && read(JSON.parse(input.completion));
      return mail && mail.id === input.id && mail.to === id && confirms(wake, mail.from, mail);
    });
    return reply && `completion mail ${reply.id}`;
  }
  if (wake.kind !== "dependency" || !wake.automation) return;
  const deliveries = inputs.filter((input) => input.timer === wake.automation);
  if (!deliveries.length) return;
  const row = lookup(file, id, wake);
  if (!row) return;
  if (row.status === "active" && row.due) {
    const expected = `msg_${wake.automation}_${row.runs + 1}_send`;
    if (!deliveries.some((input) => input.id === expected)) return;
    if (
      failed(row) &&
      opened(file, (db) =>
        db.query("SELECT 1 FROM session_message WHERE id = ? AND time_created <= ?").get(expected, row.updated),
      )
    )
      return;
    return settling;
  }
  const result = receipt(park, row);
  if (result && deliveries.some((input) => input.id === result.message))
    return `check ${result.message} reporting ${JSON.stringify(result.proof.slice(0, 500))}`;
}

export function returned(park: Park, source: string) {
  return `Park cleared by ${source}: ${handoff(park)}. Check new input, evidence and standing holds first. This grants no approval. ${
    park.resume
      ? "Resume only the approved next step if still applicable."
      : "Bring next back to Cullyn; do not start it without approval."
  }`;
}
