import type { Plugin } from "@opencode/plugin/effect";
import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Effect, Schema, Struct } from "effect";
import { opened } from "../mail/store.ts";
import { writes } from "../sessions/writes.ts";
import type { Note } from "./offer.ts";
import { parse } from "./parse.ts";
import { Editable, FormID, type ReviewMarker } from "./rpc.ts";
import { selected } from "./seats.ts";
import { readFlow, settled, StoredFlow, utc, type Flow } from "./state.ts";

export const serial = writes("opencode.workflow.queues");

const identity = {
  sessionID: Session.ID,
  messageID: SessionMessage.ID,
  fenceID: SessionMessage.ID,
  sequence: Schema.Int,
  callID: Tool.CallID,
  formID: Form.ID,
  notice: SessionMessage.ID,
  directory: Schema.NonEmptyString,
  workspaceID: Schema.optionalKey(Schema.NonEmptyString),
  edits: Schema.optionalKey(Schema.String),
  feedbackAt: Schema.optionalKey(Schema.Int),
};

export const ProposalInput = Schema.Struct({
  propose: Schema.Union([Schema.Literal(true), Schema.String]),
  ready: Schema.optionalKey(Schema.Boolean),
  recommend: Schema.optionalKey(Schema.Literal("focus")),
});

const Draft = Schema.Struct({
  ...identity,
  state: Schema.Literal("pending"),
  source: Schema.NonEmptyString,
  before: Schema.optionalKey(StoredFlow),
  busy: Schema.Int,
  starts: Schema.optionalKey(Schema.Literal(2)),
  editable: Schema.optionalKey(Editable),
  input: ProposalInput,
  opened: Schema.optionalKey(Schema.Struct({ idle: SessionMessage.ID, at: Schema.Int })),
  choice: Schema.optionalKey(Schema.NonEmptyString),
  answeredAt: Schema.optionalKey(Schema.Int),
});
export type Draft = typeof Draft.Type;

const Starting = Schema.Struct({
  ...Draft.fields,
  state: Schema.Literal("starting"),
});
export type Starting = typeof Starting.Type;
const Result = Schema.Struct({
  ...identity,
  state: Schema.Literals([
    "approved",
    "blocked",
    "withdrawn",
    "superseded",
    "interrupted",
    "dismissed",
    "delayed",
    "recheck",
    "revise",
  ]),
  delivery: Schema.Literals(["sending", "admitted", "failed", "unknown", "silent"]),
  intent: Schema.optionalKey(Schema.String),
  interrupted: Schema.optionalKey(Schema.Literal(true)),
});
const Review = Schema.Union([Draft, Starting, Result]);
export type Review = typeof Review.Type;
export type Result = typeof Result.Type;
const decode = Schema.decodeUnknownSync(Review, { onExcessProperty: "error" });
const encode = Schema.encodeSync(Review);
export const reviewKey = (root: string) => `review/${root}`;
export const openingKey = (root: string) => `opened/${root}`;
export const flowKey = (root: string) => `flow/${root}`;
const namespace = `plugin:${"workflow"
  .split("")
  .map((c) => c.charCodeAt(0).toString(16).padStart(4, "0"))
  .join("")}:`;

function record(root: string, value: unknown) {
  let row: Review;
  try {
    row = decode(value);
  } catch {
    throw new Error("Invalid workflow review record.");
  }
  if (row.sessionID !== root) throw new Error("Workflow review belongs to a different session.");
  return row;
}

export function unsettled(row: { readonly state: unknown }) {
  return (
    row.state === "pending" ||
    row.state === "starting" ||
    ("delivery" in row && (row.delivery === "sending" || row.delivery === "unknown"))
  );
}

export function reviewing(file: string, root: string): "open" | "settling" | undefined {
  try {
    const stored = opened(file, (db) =>
      db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?").get(namespace + reviewKey(root)),
    );
    const row = stored && record(root, JSON.parse(stored.value));
    if (!row || !unsettled(row)) return;
    return row.state === "pending" && !row.choice ? "open" : "settling";
  } catch {
    return "settling";
  }
}

export function ref(row: Review) {
  return Struct.pick(row, Struct.keys(identity));
}

const receipt = `
  SELECT 1 FROM session_inbox
    WHERE id = ?1 AND session_id = ?2 AND type = 'synthetic'
      AND payload ->> '$.metadata.source' = 'workflow'
      AND payload ->> '$.metadata.state' = ?5
      AND payload ->> '$.metadata.formID' = ?3
      AND payload ->> '$.metadata.callID' = ?4
  UNION ALL
  SELECT 1 FROM session_message
    WHERE id = ?1 AND session_id = ?2 AND type = 'synthetic'
      AND data ->> '$.metadata.source' = 'workflow'
      AND data ->> '$.metadata.state' = ?5
      AND data ->> '$.metadata.formID' = ?3
      AND data ->> '$.metadata.callID' = ?4
  LIMIT 1`;

const press = `
  SELECT seq, time_created AS at, data ->> '$.metadata.said' AS said FROM session_message
  WHERE session_id = ?1 AND type = 'synthetic' AND data ->> '$.metadata.source' = 'workflow'
    AND data ->> '$.metadata.state' = 'approved' AND data ->> '$.metadata.formID' = ?2
  LIMIT 1`;

export function pressed(file: string, root: string, { approval }: Flow) {
  if (approval === undefined) return undefined;
  const found = opened(file, (db) =>
    db.query<{ seq: number; at: number; said: string | null }, [string, string]>(press).get(root, approval),
  );
  return found ?? undefined;
}

export function involvedAt(file: string, root: string, flow: Flow) {
  if (flow.focus) return flow.focus;
  const start = pressed(file, root, flow);
  if (!start) throw new Error(`workflow: no start time for the Focus plan of ${root}`);
  return utc(new Date(start.at));
}

export type Plan = { readonly formID?: string; readonly at?: string };

export function focusPlans(file: string, roots: readonly string[]) {
  const prefix = namespace + flowKey("");
  const rows = opened(file, (db) =>
    db
      .query<{ key: string; value: string }, [string]>(
        "SELECT key, value FROM kv WHERE key IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(roots.map((root) => prefix + root))),
  );
  const found = new Map<string, Plan | Error>();
  for (const { key, value } of rows) {
    const root = key.slice(prefix.length);
    try {
      const flow = readFlow(JSON.parse(value));
      const { stake, steps, errors } = parse(flow.source);
      if (errors.length || !steps.length || (flow.approval !== undefined && !Schema.is(FormID)(flow.approval)))
        throw new Error("Invalid workflow plan.");
      if (steps.every(({ n }) => settled(flow, n))) continue;
      found.set(root, {
        formID: flow.approval,
        at: flow.focus ?? (stake === "focus" ? involvedAt(file, root, flow) : undefined),
      });
    } catch (cause) {
      found.set(root, new Error(`the stored plan of ${root} can't be read`, { cause }));
    }
  }
  return found;
}

export function ran(file: string, root: string) {
  return opened(file, (db) =>
    Boolean(
      db
        .query(
          `SELECT 1 FROM session_message WHERE session_id = ? AND type = 'synthetic'
             AND data ->> '$.metadata.source' = 'workflow' AND data ->> '$.metadata.state' = 'approved' LIMIT 1`,
        )
        .get(root),
    ),
  );
}

export function delivery(file: string, row: Review, state: Result["state"]) {
  try {
    const found = opened(file, (db) => db.query(receipt).get(row.notice, row.sessionID, row.formID, row.callID, state));
    return found ? "admitted" : "failed";
  } catch {
    return "unknown";
  }
}

export function reviews(
  ctx: Plugin.Context,
  promise: typeof Effect.runPromise,
  changed: (root: string, row?: Review) => Promise<void>,
) {
  const read = async (root: string) => {
    const value = await promise(ctx.storage.get(reviewKey(root)));
    if (value !== undefined) return record(root, value);
  };
  const save = async (row: Review) => {
    await promise(ctx.storage.set(reviewKey(row.sessionID), encode(row)));
    await changed(row.sessionID, row);
  };
  const remove = async (root: string) => {
    await promise(ctx.storage.remove(reviewKey(root)));
    await promise(ctx.storage.remove(openingKey(root)));
    await changed(root);
  };
  const send = (row: Review, note: Omit<Note, "state"> & { state: Result["state"]; said?: string }) =>
    promise(
      ctx.session.synthetic({
        sessionID: row.sessionID,
        id: row.notice,
        description: note.description,
        text: note.text,
        metadata: {
          source: "workflow",
          state: note.state,
          formID: row.formID,
          callID: row.callID,
          ...(note.state === "interrupted" && note.resume !== false && { reason: "unopened" }),
          ...(note.said && { said: note.said }),
        },
        ...(note.resume === false && { resume: false }),
      }),
    );

  return { read, save, remove, send };
}

function instruction(row: Result, marker: ReviewMarker | undefined) {
  if (row.edits !== undefined)
    return `These picks need a fresh proposal: ${selected(row.edits)}. Never start the original instead.`;
  if (row.feedbackAt !== undefined)
    return "Feedback requests changes. Only a newer yes in chat can start the original plan.";
  if (row.state === "delayed") return "Do not repeat immediately. Reassess on a later useful turn.";
  if (row.state === "dismissed")
    return "Do not offer the same plan again on your own. If the user says what they want instead, revise it and propose that if a plan is still needed.";
  if (row.interrupted) return "Do not repeat automatically. Wait for the user to return before a fresh review.";
  if (marker)
    return "It was cut off and no dismissal was recorded. Handle anything newer first. If the user clearly says yes to it in chat, start it with `yes`. Otherwise, if the plan is still wanted, propose it in full once more.";
  return "Only the user can start a fresh proposal.";
}

export function reviewStatus(row: Review | undefined, marker: ReviewMarker | undefined) {
  if (!row || row.state === "approved" || row.state === "superseded") return;
  if (row.state === "starting") return marker && "Workflow approval delivery is uncertain. Do not start or retry.";
  if (row.state === "pending") return "Workflow review pending. This proposal is not approved.";
  if (!marker && (row.state === "interrupted" || row.state === "withdrawn")) return;
  const problem = row.delivery === "admitted" || row.delivery === "silent" ? "" : ` Notice delivery: ${row.delivery}.`;
  return `Last workflow review: ${row.state}${row.interrupted ? " (interrupted)" : ""}. No start confirmed.${problem} ${instruction(row, marker)}`;
}
