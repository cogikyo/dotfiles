import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import { Agent } from "@opencode/schema/agent";
import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, Clock, DateTime, Deferred, Effect, Latch, Option, Schedule, Schema, Scope, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { unavailable } from "../lanes/pick.ts";
import { digest, goable, yes as grant, type Item } from "../publish/item.ts";
import { atCall, follows, protect } from "../mail/admission.ts";
import { beforeOffer } from "../mail/consumer.ts";
import { opened } from "../mail/store.ts";
import { barred, frozen, humanInput, humanUser, reply as userReply } from "../sessions/hold.ts";
import { content } from "../sessions/query.ts";
import { status as project } from "../sessions/snooze/ledger.ts";
import { warning } from "../sessions/snooze/terms.ts";
import { tag } from "../sessions/tags.ts";
import {
  blockedNote,
  choiceNote,
  decision,
  expected,
  form,
  interruptedNote,
  late,
  lateNote,
  latest,
  matches,
  repeated,
  offer,
  startToken,
  submitted,
  submittedPlan,
  trace,
  unopenedNote,
  vet,
  wakes,
  withdrawnNote,
  type Decision,
  type Message,
  type Note,
  type Offer,
  type Propose,
} from "./offer.ts";
import { parse, shipped } from "./parse.ts";
import {
  delivery,
  openingKey,
  ProposalInput,
  ref,
  reviewing,
  reviewKey,
  unsettled,
  type Draft,
  type Result,
  type Review,
  type Starting,
  type reviews,
} from "./review.ts";
import { routePlan } from "./routing.ts";
import { Editable, ReviewMarker, type Choice, type Proposal } from "./rpc.ts";
import { editable, effective, keepPins, picks, selected, verifyPicks } from "./seats.ts";
import { plain, resolve, type Ship, type Vault } from "./ship.ts";
import { involved, since, utc, type Flow } from "./state.ts";
import { shorten } from "./summary.ts";
import { FRESH, heard, spentBy, type Words } from "./yes.ts";

type Withdraw = "settled" | "user" | "replaced" | "gone" | "interrupted";

type Forms = SessionApi<unknown>["form"];
type Store = {
  file: string;
  serial: <T>(root: string, work: () => Promise<T>) => Promise<T>;
  readFlow: (root: string) => Promise<Flow | undefined>;
  save: (root: string, flow: Flow | undefined) => Promise<void>;
  scan: (prefix: string) => Promise<{ key: string; value: unknown }[]>;
  promise: typeof Effect.runPromise;
  records: ReturnType<typeof reviews>;
  ships: Vault;
  started: (root: string) => Promise<void>;
};
type Started = {
  readonly prepare: (top: string, before: Flow | undefined, after: Flow) => Promise<string>;
  readonly format: (after: Flow, prepared: string) => string;
};
type Run = Store & {
  ctx: Plugin.Context;
  api: Forms;
  scope: Scope.Scope;
  owned: Set<Entry>;
  closed: boolean;
  notice: Started;
};
type Signal =
  | { readonly kind: "reply"; readonly answer: Form.Answer; readonly at: number }
  | { readonly kind: "cancelled" }
  | { readonly kind: "withdrawn"; readonly reason: Withdraw };
type Entry = Offer & {
  items: readonly Item[];
  chosen: readonly string[];
  release?: () => void;
  owner: Set<Entry>;
  draft: Draft;
  signal: Deferred.Deferred<Signal>;
  ready: Latch.Latch;
  open: boolean;
  worker?: "opening" | "recovering" | "reviewing";
  withdrawn?: Withdraw;
};

const OFFERS = Symbol.for("opencode.workflow.offers");
const host = globalThis as typeof globalThis & { [OFFERS]?: Map<string, Entry> };
const pending = (host[OFFERS] ??= new Map());

export function invalidate(root: string, reason: Withdraw) {
  const entry = pending.get(root);
  if (!entry) return;
  if (entry.worker) drop(entry, reason);
  else release(entry, reason);
}

export async function taken(
  root: string,
  formID: string,
  records: Pick<Store["records"], "read">,
  ships: Pick<Vault, "read">,
) {
  const row = await records.read(root);
  if (row?.formID !== formID || ["interrupted", "withdrawn", "superseded"].includes(row.state)) return "lost";
  if (row.state !== "pending" || row.choice) return "saved";
  const ship = await ships.read(root);
  return ship?.form === formID && ship.chosen ? "saved" : "open";
}

const ANSWERED = "The user already answered this workflow review. End the turn so that answer applies.";

function settling(row: Draft) {
  const entry = pending.get(row.sessionID);
  return !!row.choice || (!!entry && Deferred.isDoneUnsafe(entry.signal));
}

export async function rebase(root: string, records: Store["records"], flow: Flow | undefined) {
  const row = await records.read(root);
  if (row?.state !== "pending") return;
  if (!flow || flow.rev !== row.before?.rev || flow.approval !== row.before.approval)
    throw new Error(
      settling(row)
        ? ANSWERED
        : "A plan is still waiting for the user, so nothing was changed. Call workflow({ withdraw: true }) to take that plan back, or change or finish the active workflow after the user answers.",
    );
  const draft = { ...row, before: flow };
  const entry = pending.get(root);
  if (entry)
    Object.assign(entry, offer(flow, draft.source, draft.formID, entry.workflow.card.summary, draft.editable), {
      draft,
    });
  await records.save(draft);
}

const transcript = `json_object('id', m.id, 'type', m.type, 'agent', m.data ->> '$.agent', 'outcome', m.data ->> '$.outcome',
      'metadata', m.data -> '$.metadata', 'content', json(${content("m")})) AS message`;

const messagesFromFence = (includePark: boolean) => `
  SELECT s.time_busy AS busy, s.time_idle AS at, s.title, s.metadata,
    s.time_compacting IS NOT NULL AS compacting,
    s.time_idle >= s.time_busy AND s.time_suspended IS NULL AND s.idle_outcome = 'succeeded' AS ready,
    s.time_idle >= s.time_busy AND s.time_suspended IS NULL AND s.time_compacting IS NULL AND NOT s.doorbell AS resting,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id) AS queued,
    ${transcript}
  FROM session_v2 s JOIN session_message m ON m.session_id = s.id
  WHERE s.id = ?1 AND s.parent_id IS NULL AND s.directory = ?2 AND s.workspace_id IS ?4
    AND (s.agent IS NULL OR s.agent = 'collab')
    AND s.time_archived IS NULL AND s.revert IS NULL
    AND json_extract(s.metadata, '$.closed') IS NULL
    ${includePark ? "" : "AND json_extract(s.metadata, '$.park') IS NULL"}
    AND json_extract(s.metadata, '$.automation') IS NULL AND json_extract(s.metadata, '$.parkAsk') IS NULL
    AND m.seq >= (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?3)
  ORDER BY m.seq`;

export function awaiting(
  sessionID: string,
  busy: DateTime.Utc | number | undefined,
  messages: readonly Message[],
  flow: Flow | undefined,
) {
  const entry = pending.get(sessionID);
  if (!entry || !busy || !isDeepStrictEqual(entry.before, flow)) return;
  const state = trace(entry, messages, typeof busy === "number" ? busy : DateTime.toEpochMillis(busy));
  if (state && !state.idle) return state.mailed ? "mail" : "proposal";
}

function includesOpening(messages: readonly Message[], draft: Draft) {
  const opening = draft.opened;
  return !opening || messages.some((m) => m.type === "idle" && m.id === opening.idle);
}

type Input = Pick<Message, "id" | "type" | "metadata">;

function fromUser(id: string, metadata: Input["metadata"]) {
  const { origin, ...rest } = metadata ?? {};
  return humanUser(id, origin === "lab" ? rest : metadata);
}

function yielded(file: string, { sessionID, sequence }: Review) {
  return opened(file, (db) =>
    db
      .query<{ metadata: string }, [string, number]>(
        `SELECT data -> '$.metadata' AS metadata FROM session_message
           WHERE session_id = ?1 AND seq > ?2 AND type = 'synthetic' AND json_type(data, '$.metadata') = 'object'
         UNION ALL SELECT payload -> '$.metadata' FROM session_inbox
           WHERE session_id = ?1 AND type = 'synthetic' AND json_type(payload, '$.metadata') = 'object'`,
      )
      .all(sessionID, sequence)
      .some(({ metadata }) => wakes(sessionID, JSON.parse(metadata))),
  );
}

function snapshot(file: string, entry: Entry): { idle: string | undefined } | undefined {
  const { sessionID, directory, workspaceID } = entry.draft;
  if (pending.get(sessionID) !== entry || entry.withdrawn) return;
  type Row = {
    busy: number;
    at: number;
    compacting: number;
    ready: number;
    resting: number;
    message: string;
  };
  return opened(file, (db) => {
    db.run("BEGIN");
    const rows = db
      .query<Row, [string, string, string, string | null]>(messagesFromFence(false))
      .all(sessionID, directory, entry.fenceID, workspaceID ?? null);
    if (!rows.length) return;
    const { busy, at, compacting, ready, resting } = rows[0];
    const messages: Message[] = rows.map(({ message }) => JSON.parse(message));
    if (!includesOpening(messages, entry.draft)) return;
    type Item = { id: string; type: string; metadata: string | null };
    const inbox = db
      .query<Item, [string]>(
        "SELECT id, type, payload -> '$.metadata' AS metadata FROM session_inbox WHERE session_id = ?",
      )
      .all(sessionID)
      .map(({ metadata, ...item }): Input => ({ ...item, metadata: metadata ? JSON.parse(metadata) : undefined }))
      .filter((item) => !late(entry, item));
    if (!inbox.every((item) => expected(sessionID, item))) return;
    const quiet = resting && inbox.every(({ metadata }) => wakes(sessionID, metadata));
    const coming = quiet ? [] : inbox;
    const state = trace(entry, [...messages, ...coming], busy);
    if (!state || (compacting && !state.woken)) return;
    if (coming.length) return { idle: undefined };
    if (state.woken) return { idle: resting ? state.idle : undefined };
    if (ready && state.idle) return { idle: state.idle };
    if (!ready && (!state.idle || (state.mailed && at >= busy))) return { idle: undefined };
  });
}

const handoff = Schema.is(
  Schema.Struct({
    handoff: Schema.Literal("workflow"),
    workflow: Schema.Struct({
      id: Form.ID,
      base: Schema.Int,
      card: Schema.optionalKey(Schema.Struct({ summary: Schema.optionalKey(Schema.String) })),
      editable: Schema.optionalKey(Editable),
    }),
  }),
);

function proposed(message: Message, row?: Review) {
  if (message.type !== "assistant" || message.agent !== "collab") return false;
  return message.content?.some((part) => {
    if (part.type !== "tool" || part.name !== "workflow" || part.executed || part.state?.status !== "completed")
      return false;
    const meta = part.state.metadata;
    return handoff(meta) && (!row || (part.id === row.callID && meta.workflow.id === row.formID));
  });
}

const offering = `SELECT ${transcript} FROM session_message m WHERE m.session_id = ? AND m.id = ?`;
const proposedInput = Schema.decodeUnknownOption(ProposalInput, { onExcessProperty: "error" });

function original(file: string, row: Review) {
  const found = opened(file, (db) =>
    db.query<{ message: string }, [string, string]>(offering).get(row.sessionID, row.messageID),
  );
  const call: Message | undefined = found && JSON.parse(found.message);
  if (!call || !proposed(call, row)) return;
  const parts = call.content?.filter((part) => part.type === "tool" && part.id === row.callID);
  if (parts?.length !== 1) return;
  const [part] = parts;
  const input = Option.getOrUndefined(proposedInput(part.state?.input));
  if (!input || (input.recommend && !input.ready)) return;
  const source = submittedPlan(call, row.callID);
  const meta = part.state?.metadata;
  if (source && handoff(meta))
    return {
      source,
      base: meta.workflow.base,
      summary: meta.workflow.card?.summary,
      editable: meta.workflow.editable,
      input,
      part,
    };
}

const newerInput = `SELECT 1 FROM session_message WHERE session_id = ? AND seq > ? AND ${humanInput("data", "lab")} LIMIT 1`;
const edited = (file: string, { sessionID, sequence }: Review) =>
  opened(file, (db) => !!db.query(newerInput).get(sessionID, sequence));
const replacingInput = `SELECT 1 FROM session_inbox WHERE session_id = ? AND (type = 'move' OR (${humanInput("payload", "lab")})) LIMIT 1`;

function hidden(file: string, row: Review, metadata: string | null) {
  const root = { id: row.sessionID, metadata: metadata && JSON.parse(metadata) };
  if ((row.state === "interrupted" || row.state === "withdrawn") && frozen(file, root)) return false;
  return root.metadata?.park || barred(file, root);
}

function history(file: string, row: Review) {
  const { sessionID, directory, workspaceID, messageID } = row;
  type Row = {
    title: string | null;
    metadata: string | null;
    ready: number;
    compacting: number;
    queued: number;
    message: string;
  };
  return opened(file, (db) => {
    db.run("BEGIN");
    if (db.query(newerInput).get(sessionID, row.sequence)) return "superseded";
    const rows = db
      .query<Row, [string, string, string, string | null]>(messagesFromFence(true))
      .all(sessionID, directory, row.fenceID, workspaceID ?? null);
    if (!rows.length) return;
    const { title, metadata, ready, compacting, queued } = rows[0];
    if (tag(title ?? undefined)?.state || hidden(file, row, metadata)) return;
    if (db.query(replacingInput).get(sessionID)) return "superseded";
    const messages: Message[] = rows.map(({ message }) => JSON.parse(message));
    const call = messages.findIndex((message) => message.id === messageID);
    if (call < 0) return;
    const later = messages.slice(call + 1);
    if (later.some((message) => message.type === "location-switched" || proposed(message))) return "superseded";
    const idle = !!ready && !compacting;
    const succeeded = idle && later.find((message) => message.type === "idle")?.outcome === "succeeded";
    return { messages, call, quiet: idle && !queued, succeeded };
  });
}

function historyState(file: string, entry: Entry) {
  const active = pending.get(entry.draft.sessionID);
  if (active && active !== entry) return "superseded";
  const result = history(file, entry.draft);
  if (result === "superseded") return result;
  if (!result || submitted(entry, result.messages) === undefined) return "unknown";
  return "current";
}

export function marker(file: string, row: Review | undefined) {
  if (!row || (row.state !== "interrupted" && row.state !== "withdrawn" && row.state !== "starting")) return;
  const result = history(file, row);
  if (!result || result === "superseded" || !proposed(result.messages[result.call], row)) return;
  const source = submittedPlan(result.messages[result.call], row.callID);
  if (!source || (row.state === "starting" && source !== row.source)) return;
  if (row.state === "starting" && delivery(file, row, "approved") === "admitted") return;
  const value = {
    root: row.sessionID,
    formID: row.formID,
    messageID: row.fenceID,
    status: row.state === "starting" ? "unconfirmed" : "interrupted",
  };
  if (Schema.is(ReviewMarker)(value)) return value;
}

export const check = Effect.fn("workflow.check")(function* (ctx: Plugin.Context, workflow: Proposal) {
  if (!workflow.seats.length) return;
  const [{ data: models }, { data: agents }] = yield* Effect.all([
    ctx.model.list({ types: ["chat"] }),
    ctx.agent.list(),
  ]);
  const listed = models.filter(({ status }) => status !== "deprecated");
  for (const { n, provider_id: providerID, model_id: id, variant } of workflow.seats) {
    const row = workflow.card.steps.find((step) => step.n === n)!;
    const name = `${row.owner}/${row.scope}`;
    if (!agents.some((agent) => agent.id === name && agent.mode !== "primary" && !agent.hidden))
      return yield* new Tool.Error({ message: `Step ${n}: ${name} is not an available subagent.` });
    const why = unavailable(listed, { providerID, id, variant });
    if (why) return yield* new Tool.Error({ message: `Step ${n}: ${why}. Revise the plan.` });
  }
});

function drop(entry: Entry, reason: Withdraw) {
  const { sessionID } = entry.context;
  if (pending.get(sessionID) !== entry) return;
  entry.withdrawn ??= reason;
  pending.delete(sessionID);
  Deferred.doneUnsafe(entry.signal, Effect.succeed({ kind: "withdrawn", reason }));
  entry.ready.openUnsafe();
}

const GONE_EVENTS = new Set(["session.archived", "session.moved", "session.deleted", "session.revert.staged"]);
const FORM_EVENTS = new Set(["form.replied", "form.cancelled"]);
const TURN_EVENTS = new Set([
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.started",
]);

function held(file: string, sessionID: string, metadata: Session.Metadata) {
  return (
    metadata.closed ||
    metadata.park ||
    metadata.parkAsk ||
    metadata.automation ||
    barred(file, { id: sessionID, metadata })
  );
}

function onEvent(
  run: Run,
  entry: Entry,
  event: { readonly type: string; readonly created: number; readonly data: any },
) {
  if (event.type === "session.renamed") {
    if (tag(event.data.title)?.state) drop(entry, "gone");
    return;
  }
  if (event.type === "session.metadata.updated") {
    const { metadata, sessionID } = event.data;
    if (held(run.file, sessionID, metadata)) drop(entry, "gone");
    return;
  }
  if (event.type === "session.agent.selected") {
    if (event.data.agent !== entry.context.agent) drop(entry, "gone");
    return;
  }
  if (event.type === "session.inbox.enqueued") {
    const { sessionID, inboxID, item } = event.data;
    if (item.type === "synthetic" && !entry.draft.opened) return;
    const input: Input = { id: inboxID, type: item.type, metadata: item.payload.metadata };
    if (expected(sessionID, input) || late(entry, input)) return;
    if (item.type === "user" && fromUser(inboxID, input.metadata)) return drop(entry, "user");
  }
  if (GONE_EVENTS.has(event.type)) return drop(entry, "gone");
  if (FORM_EVENTS.has(event.type)) return onForm(entry, event);
  if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return;
  if (!TURN_EVENTS.has(event.type) || !snapshot(run.file, entry)) drop(entry, "interrupted");
}

function onForm(entry: Entry, event: { readonly type: string; readonly created: number; readonly data: any }) {
  if (!entry.open || entry.workflow.id !== event.data.id) return;
  if (Deferred.isDoneUnsafe(entry.signal)) return drop(entry, "interrupted");
  if (event.type === "form.cancelled") {
    Deferred.doneUnsafe(entry.signal, Effect.succeed({ kind: "cancelled" }));
    entry.ready.openUnsafe();
    return;
  }
  answered(entry, structuredClone(event.data.answer), event.created);
}

function answered(entry: Entry, answer: Form.Answer, at: number) {
  Deferred.doneUnsafe(entry.signal, Effect.succeed({ kind: "reply", answer, at }));
}

function sameLocation(ctx: Plugin.Context, loc: { readonly directory: string; readonly workspaceID?: string }) {
  return loc.directory === ctx.location.directory && loc.workspaceID === ctx.location.workspaceID;
}

function eligible(run: Run, session: Session.Info) {
  return (
    sameLocation(run.ctx, session.location) &&
    !ineligible(session) &&
    !session.metadata?.parkAsk &&
    (!session.agent || session.agent === "collab") &&
    !barred(run.file, session)
  );
}

function running(run: Run, session: Session.Info, sessionID: string) {
  if (session.id !== sessionID || !eligible(run, session) || !session.time.busy) return;
  const busy = DateTime.toEpochMillis(session.time.busy);
  if (!session.time.idle || DateTime.toEpochMillis(session.time.idle) < busy) return busy;
}

const watch = Effect.fn("workflow.watch")(function* (run: Run) {
  const { ctx, owned } = run;
  yield* ctx.event
    .subscribe({
      types: [
        "form.replied",
        "form.cancelled",
        "location.shutdown",
        "session.renamed",
        "session.metadata.updated",
        "session.agent.selected",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.inbox.enqueued",
        "session.inbox.cancelled",
        "session.compaction.started",
        "session.revert.staged",
        "session.archived",
        "session.moved",
        "session.deleted",
      ],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "location.shutdown") {
            if (event.location && sameLocation(ctx, event.location)) yield* close(run);
            return;
          }
          if (event.type === "session.moved" && sameLocation(ctx, event.data.location)) {
            yield* recoverRoot(run, event.data.sessionID);
            return;
          }
          const entry = pending.get(event.data.sessionID);
          if (!entry || entry.owner !== owned) return;
          if (FORM_EVENTS.has(event.type)) {
            if (event.location ? !sameLocation(ctx, event.location) : event.type === "form.cancelled") return;
          } else if (!follows(event, entry.draft.sequence)) return;
          try {
            onEvent(run, entry, event);
          } catch (error) {
            drop(entry, "interrupted");
            yield* Effect.logError("workflow: event verification failed", error);
          }
          if (entry.withdrawn && !entry.worker) yield* finish(run, entry);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
});

const formState = (api: Forms, target: { sessionID: string; formID: Form.ID }) =>
  api.get(target).pipe(
    Effect.repeat({
      while: (detail) => detail.state.status === "pending",
      times: 3,
      schedule: Schedule.spaced("10 millis"),
    }),
  );

function native(entry: Entry) {
  return form(entry.context, entry.workflow, entry.draft, entry.items);
}

function recognized(entry: Entry, stored: unknown) {
  return isDeepStrictEqual(native(entry), stored);
}

async function lookup(run: Run, entry: Entry, signalled = false) {
  const { sessionID, formID } = entry.draft;
  const detail = await run.promise(
    (signalled ? formState(run.api, { sessionID, formID }) : run.api.get({ sessionID, formID })).pipe(Effect.option),
  );
  if (Option.isNone(detail)) return;
  const { state, ...stored } = detail.value;
  return recognized(entry, stored) ? state : { status: "cancelled" as const };
}

async function allowed(run: Run, entry: Entry | Review) {
  const { sessionID } = "draft" in entry ? entry.draft : entry;
  const session = await run.promise(run.ctx.session.get({ sessionID }).pipe(Effect.option));
  return Option.isSome(session) && session.value.id === sessionID && eligible(run, session.value);
}

const refusals = new Set<Result["state"]>(["dismissed", "delayed", "recheck"]);

function lapsed(row: Review, otherwise: Result["state"], answer?: Result["state"]): Result {
  return { ...ref(row), state: answer && refusals.has(answer) ? answer : otherwise, delivery: "silent" };
}

const answerOf = (choice: Decision | undefined) =>
  choice && choice.kind !== "run" ? choiceNote(choice).state : undefined;

const wakeLimit = `
  SELECT type = 'synthetic' AND data ->> '$.metadata.state' = 'interrupted' AS woken
  FROM session_message WHERE session_id = ? AND seq < ? AND (
    ${userReply("lab")}
    OR (type = 'synthetic' AND data ->> '$.metadata.source' = 'workflow' AND (
      data ->> '$.metadata.state' IN ('approved', 'blocked', 'delayed', 'dismissed', 'recheck', 'revise')
      OR (data ->> '$.metadata.state' = 'interrupted' AND data ->> '$.metadata.reason' = 'unopened'))))
  ORDER BY seq DESC LIMIT 1`;

function canSend(run: Run, { sessionID, sequence }: Draft, note: Note, seen: { quiet: boolean; succeeded: boolean }) {
  if (note.resume === false) return seen.quiet;
  if (run.closed) return false;
  if (note.state !== "interrupted") return true;
  if (!seen.succeeded) return false;
  return opened(
    run.file,
    (db) => !db.query<{ woken: number }, [string, number]>(wakeLimit).get(sessionID, sequence)?.woken,
  );
}

async function tell(run: Run, entry: Entry | Draft, note: Note, interrupted = false) {
  const draft = "draft" in entry ? entry.draft : entry;
  if (draft.edits !== undefined) {
    const reason =
      note.state === "blocked"
        ? note.text
        : "The edited start was interrupted. Do not start the original plan. Request a fresh review.";
    note = { ...note, text: `${reason} The user picked ${selected(draft.edits)}.` };
  }
  const outcome = { ...ref(draft), state: note.state, ...(interrupted && { interrupted: true as const }) };
  const row: Result = {
    ...outcome,
    delivery: "sending",
    intent: note.text,
  };
  await run.records.save(row);
  const valid = await allowed(run, entry);
  const seen = valid ? history(run.file, draft) : undefined;
  if (seen === "superseded") return run.records.save(lapsed(draft, "superseded", note.state));
  if (!seen || !canSend(run, draft, note, seen)) return run.records.save({ ...row, delivery: "silent" });
  if (note.state !== "interrupted" && (!("draft" in entry) || submitted(entry, seen.messages) === undefined))
    return run.records.save({ ...ref(draft), state: "interrupted", delivery: "silent" });
  await run.records
    .send(draft, note)
    .catch((error: unknown) => run.promise(Effect.logError("workflow: notice failed", error)));
  await confirmNotice(run, row);
}

async function resend(run: Run, row: Result) {
  const { state } = row;
  if (state !== "approved" && state !== "superseded" && delivery(run.file, row, state) === "failed") {
    const seen = (await allowed(run, row)) ? history(run.file, row) : undefined;
    if (seen === "superseded") return run.records.save(lapsed(row, "superseded", state));
    if (!seen || (state !== "revise" && state !== "recheck" && !seen.quiet))
      return run.records.save({ ...row, delivery: "silent" });
    await run.records
      .send(row, { ...repeated(state, !!row.interrupted), ...(row.intent && { text: row.intent }) })
      .catch((error: unknown) => run.promise(Effect.logError("workflow: notice failed", error)));
  }
  await confirmNotice(run, row);
}

async function confirmNotice(run: Run, row: Result) {
  const result = delivery(run.file, row, row.state);
  const { intent, ...settled } = row;
  if (result !== row.delivery) await run.records.save({ ...(result === "admitted" ? settled : row), delivery: result });
  if (result === "unknown") throw new Error("Workflow notice delivery remains uncertain.");
}

type Reply = {
  at: number;
  focus: boolean;
  goes: readonly string[];
  edits?: readonly Choice[];
  prepared: string;
  words?: Words;
};
type Verify = () => Promise<"ready" | "mail" | undefined>;

const approvals = ({ items }: Entry, goes: readonly string[]) => {
  const go = items.filter((item) => goes.includes(item.id) && goable(item));
  if (!items.length) return "";
  const listed = go.map(({ kind, target }) => `${kind} ${target}`).join("; ");
  return `\nThe user set to Go: ${listed || "nothing"}. Publish runs those without a card once their step is ready. Everything else still needs their yes.`;
};

const quoted = ({ id, text }: Words) => `\nThe user said yes in chat, in ${id}: "${text}"`;

async function press(run: Run, entry: Entry, reply: Omit<Reply, "prepared">, idle: string) {
  const { sessionID } = entry.draft;
  if (
    !isDeepStrictEqual(entry.draft, await run.records.read(sessionID)) ||
    !isDeepStrictEqual(entry.before, await run.readFlow(sessionID))
  )
    return;
  const verify: Verify = async () => {
    if (run.closed) return "mail";
    if (!(await allowed(run, entry))) return;
    const current = snapshot(run.file, entry);
    if (current) return current.idle === idle ? "ready" : "mail";
  };
  const initial = await verify();
  if (initial !== "ready") return initial;
  let plan;
  try {
    plan = reply.edits ? effective(entry, reply.edits) : entry;
    const prepared = await run.notice.prepare(sessionID, entry.before, plan.after).catch(() => "");
    await run.promise(check(run.ctx, plan.workflow));
    if (reply.edits) verifyPicks(run.file, sessionID, entry, plan, reply.edits);
    return start(run, entry, { ...reply, prepared }, verify, plan.after);
  } catch (error) {
    return blockedNote(error instanceof Error ? error.message : "Could not verify the approved agents and models.");
  }
}

async function start(
  run: Run,
  entry: Entry,
  { at, focus, goes, edits, prepared, words }: Reply,
  verify: Verify,
  after: Flow = entry.after,
) {
  const { draft, before: base } = entry;
  const { sessionID } = draft;
  const flow = focus || involved(after) ? since(after, utc(new Date(at))) : after;
  const starting: Starting = { ...draft, state: "starting" };
  await run.records.save(starting);
  let checked = await verify();
  let pick: Ship["pick"];
  if (checked === "ready") {
    if (entry.items.length) pick = await run.ships.start(sessionID, draft.formID, goes, edits ? flow.source : words);
    await run.save(sessionID, flow);
    checked = await verify();
  }
  if (checked === "mail") {
    await run.save(sessionID, base);
    await run.ships.rewind(sessionID, draft.formID);
    await run.records.save(draft);
    return "mail";
  }
  try {
    if (checked !== "ready") return;
    drop(entry, "settled");
    const { held: snoozing, expired } = project(run.file, sessionID, draft.formID, pick);
    const shipping = snoozing
      ? `\nProject snoozing. ${warning}`
      : expired && goes.length
        ? "\nGo choices recorded. Publish must ask again after Project Snooze, even for later taps on a card open at release."
        : approvals(entry, goes);
    await run.records.send(draft, {
      state: "approved",
      description: `Approved workflow rev ${flow.rev}${words ? ` · "${shorten(words.text, 60)}"` : ""}`,
      text:
        run.notice.format(flow, prepared) +
        shipping +
        (words ? quoted(words) : "") +
        (edits
          ? `\nThe user pinned ${selected(draft.edits!)}. Keep those picks unless they direct a change. Run this exact plan:\n${flow.source}`
          : ""),
      ...(snoozing && { resume: false }),
      ...(words && { said: words.id }),
    });
  } finally {
    drop(entry, "settled");
    if (await resolveStart(run, starting)) await run.started(sessionID);
  }
}

async function resolveStart(run: Run, row: Starting) {
  const result = delivery(run.file, row, "approved");
  if (result === "unknown") throw new Error("Workflow approval delivery remains uncertain.");
  if (result === "admitted") {
    await run.records.save({ ...ref(row), state: "approved", delivery: result });
    return true;
  }
  await tell(run, await rollback(run, row), interruptedNote());
  return false;
}

async function rollback(run: Run, row: Starting) {
  const draft: Draft = { ...row, state: "pending" };
  const entry = make(run, draft, []);
  const flow = await run.readFlow(row.sessionID);
  if (flow?.approval === row.formID) {
    const edits = row.edits === undefined ? undefined : picks(row.edits, entry.workflow);
    const after = edits ? effective(entry, edits).after : entry.after;
    if (
      (row.edits !== undefined && !edits) ||
      flow.rev !== after.rev ||
      flow.source !== after.source ||
      !isDeepStrictEqual(flow.pins, after.pins)
    )
      throw new Error("Unconfirmed workflow changed before rollback.");
    await run.save(row.sessionID, row.before);
  }
  await run.ships.rewind(row.sessionID, row.formID);
  return entry;
}

const rest = (entry: Entry) => entry.ready.await.pipe(Effect.timeoutOption("1 second"), Effect.asVoid);

const onRun = Effect.fn("workflow.run")(function* (run: Run, entry: Entry, reply: Omit<Reply, "prepared">) {
  const { sessionID } = entry.context;
  if (entry.workflow.editable) {
    yield* Effect.try(() => (reply.edits ? effective(entry, reply.edits) : entry)).pipe(
      Effect.flatMap(({ workflow }) => check(run.ctx, workflow).pipe(Effect.retry(Schedule.spaced("100 millis")))),
      Effect.timeoutOption("5 seconds"),
      Effect.ignore,
    );
  }
  while (true) {
    entry.ready.closeUnsafe();
    yield* run.ctx.session.wait({ sessionID });
    const current = snapshot(run.file, entry);
    if (!current || run.closed) return interruptedNote();
    if (!current.idle) {
      yield* rest(entry);
      continue;
    }
    const { idle } = current;
    const result = yield* Effect.promise(() => run.serial(sessionID, () => press(run, entry, reply, idle))).pipe(
      Effect.uninterruptible,
    );
    if (result === "mail") continue;
    return result;
  }
});

function release(entry: Entry, reason: Withdraw = "settled") {
  drop(entry, reason);
  entry.owner.delete(entry);
  entry.release?.();
}

const noted = ({ draft }: Entry, { q0, start: begun }: Form.Answer) =>
  begun === undefined ? q0 : draft.starts ? begun : `run:${draft.formID}`;

function restored({ draft, items, chosen }: Entry): Form.Answer | undefined {
  const { sessionID, formID, choice, starts } = draft;
  if (!choice) return;
  const edits: Form.Answer = draft.edits === undefined ? {} : { edits: draft.edits };
  if (!items.length) return { q0: choice, ...edits };
  const mark = digest({ form: formID, root: sessionID, items });
  const token = !starts && choice === `run:${formID}` ? `start:${mark}` : choice;
  if (token !== `start:${mark}` && token !== `focus:${mark}`) return { q0: choice, ...edits };
  return { start: token, go: chosen.length ? chosen.map((id) => grant(mark, id)) : ["hold"], ...edits };
}

function choose(entry: Entry, answer: Form.Answer) {
  const { workflow, items, chosen, draft } = entry;
  const choice = decision(workflow, answer, { root: draft.sessionID, items, starts: draft.starts });
  if (draft.choice && (draft.choice !== noted(entry, answer) || draft.edits !== answer.edits)) return;
  if (draft.choice && choice?.kind === "run" && !isDeepStrictEqual(choice.goes, chosen)) return;
  return choice;
}

async function remember(run: Run, entry: Entry, pick: Decision, reply: Extract<Signal, { kind: "reply" }>) {
  const { draft, items } = entry;
  if (draft.choice) return draft;
  const choice = noted(entry, reply.answer);
  if (typeof choice !== "string") throw new Error("Workflow answer is missing.");
  const selection =
    draft.starts && pick.kind === "run"
      ? { choice, answeredAt: reply.at, ...(pick.edits && { edits: JSON.stringify(pick.edits) }) }
      : undefined;
  if (pick.kind === "run" && items.length) {
    const opening = await openedAt(run, draft).catch(() => undefined);
    await run.ships.choose(draft.sessionID, draft.formID, pick.goes, opening?.first ?? 0, selection);
    entry.chosen = pick.goes;
  }
  const saved = {
    ...draft,
    choice,
    ...selection,
    ...(draft.editable && pick.kind === "revise" && { feedbackAt: reply.at }),
  };
  await run.records.save(saved);
  return saved;
}

function recoveredChoice(entry: Entry, state: Form.State | undefined, signal: Signal | undefined) {
  if (state?.status === "cancelled" || signal?.kind === "cancelled") return;
  if (signal?.kind === "reply") {
    if (!timely(entry, signal.at) || (state?.status === "answered" && !isDeepStrictEqual(signal.answer, state.answer)))
      return;
    return choose(entry, signal.answer);
  }
  const answer = state?.status === "answered" ? state.answer : !state ? restored(entry) : undefined;
  return answer && choose(entry, answer);
}

function recovered(entry: Entry, state: Form.State | undefined, signal: Signal | undefined): Note | undefined {
  const choice = recoveredChoice(entry, state, signal);
  if (!choice || choice.kind === "run") return;
  const note = choiceNote(choice, !!entry.draft.editable);
  if (note.resume === false) return note;
  return {
    state: note.state,
    resume: false,
    description: `${note.description}. Review interrupted. Ask to continue.`,
    text: `Workflow review interrupted. Nothing started. The user requested ${choice.kind === "recheck" ? "a double-check" : `changes: ${JSON.stringify(choice)}`}. Wait for the user to return before acting or offering a fresh review.`,
  };
}

async function cancel(run: Run, draft: Draft) {
  const { sessionID, formID } = draft;
  const session = await run.promise(run.ctx.session.get({ sessionID }).pipe(Effect.option));
  if (Option.isNone(session) || !sameLocation(run.ctx, session.value.location)) return;
  const list = await run.promise(run.api.list({ sessionID }).pipe(Effect.orElseSucceed(() => [])));
  if (list.some((f) => f.id === formID && f.metadata?.kind === "workflow"))
    await run.promise(run.api.cancel({ sessionID, formID }).pipe(Effect.ignore));
}

async function superseded(run: Run, entry: Entry) {
  if (entry.withdrawn !== "replaced") return;
  if ((await lookup(run, entry))?.status === "answered") await run.records.send(entry.draft, lateNote());
}

function evidence(row: Draft, choice?: Decision, signal?: Signal): Draft {
  if (!row.editable) return row;
  if (choice?.kind === "run" && choice.edits) return { ...row, edits: JSON.stringify(choice.edits) };
  if (choice?.kind === "revise" && row.feedbackAt === undefined)
    return { ...row, feedbackAt: signal?.kind === "reply" ? signal.at : Date.now() };
  return row;
}

async function recorded(run: Run, row: Draft) {
  const found = await run.ships.read(row.sessionID);
  const ship = found?.form === row.formID ? found : undefined;
  const draft = ship ? recoverChoice(row, ship) : row;
  return make(run, draft, plain(ship?.items ?? []), {
    summary: original(run.file, draft)?.summary,
    chosen: ship?.chosen,
  });
}

async function recall(run: Run, row: Draft, discard = false) {
  const entry = await recorded(run, row);
  const live: Entry | undefined = pending.get(row.sessionID);
  const signal: Signal | undefined =
    live?.draft.formID === row.formID && Deferred.isDoneUnsafe(live.signal)
      ? await run.promise(Deferred.await(live.signal))
      : undefined;
  await cancel(run, row);
  const state = row.opened && (await lookup(run, entry));
  if (
    !discard &&
    (entry.draft.choice || state?.status === "answered" || signal?.kind === "reply") &&
    !edited(run.file, row)
  )
    throw new Error(ANSWERED);
  const choice =
    recoveredChoice(entry, state, signal) ?? (entry.draft.choice ? choose(entry, restored(entry)!) : undefined);
  return lapsed(evidence(entry.draft, choice, signal), "superseded", answerOf(choice));
}

async function retire(run: Run, row: Draft, discard = false) {
  const result = await recall(run, row, discard);
  invalidate(row.sessionID, "user");
  await run.records.save(result);
  return result;
}

async function outstanding(run: Run, entry: Entry) {
  const { draft } = entry;
  const saved = await run.records.read(draft.sessionID);
  if (saved?.state === "starting" && saved.formID === draft.formID) {
    await resolveStart(run, saved);
    return false;
  }
  if (!saved) return false;
  if (saved.formID !== draft.formID || saved.state !== "pending") {
    if (saved.formID !== draft.formID && draft.opened) {
      await cancel(run, draft);
      await superseded(run, entry);
    }
    return false;
  }
  return saved;
}

type Settlement = {
  valid: boolean;
  position: ReturnType<typeof historyState>;
  signal: Signal | undefined;
  state: Form.State | undefined;
};

async function resumable(run: Run, entry: Entry, { position, signal, state }: Settlement) {
  if (position !== "current") return false;
  if (state?.status === "pending" && signal?.kind === "reply") state = await lookup(run, entry, true);
  if (!snapshot(run.file, entry)) return false;
  if (!signal) return true;
  const choice = recoveredChoice(entry, state, signal);
  if (signal.kind !== "reply" || choice?.kind !== "run") return false;
  await remember(run, entry, choice, signal);
  return true;
}

async function conclude(run: Run, entry: Entry, note?: Note) {
  if (!run.owned.has(entry)) return;
  const { draft } = entry;
  const saved = await outstanding(run, entry);
  if (saved === false) return;
  const valid = await allowed(run, entry);
  const state = valid && draft.opened ? await lookup(run, entry) : undefined;
  const position = valid ? historyState(run.file, entry) : "unknown";
  const verified = position === "current" && !isDeepStrictEqual(draft, saved) ? "unknown" : position;
  const signal = Deferred.isDoneUnsafe(entry.signal) ? await run.promise(Deferred.await(entry.signal)) : undefined;
  const settlement: Settlement = { valid, position: verified, signal, state };
  if (run.closed && (await resumable(run, entry, settlement))) return;
  return settle(run, entry, settlement, note);
}

async function settle(run: Run, entry: Entry, settlement: Settlement, note?: Note) {
  const { draft } = entry;
  const { valid, position, signal } = settlement;
  let { state } = settlement;
  if (draft.opened && (!state || state.status === "pending")) {
    await cancel(run, draft);
    if (valid) state = await lookup(run, entry);
  }
  drop(entry, "settled");
  await superseded(run, entry);
  const choice = recoveredChoice(entry, state, signal);
  entry.draft = evidence(draft, choice, signal);
  const answer = answerOf(choice);
  if (position === "superseded" || entry.withdrawn === "user" || entry.withdrawn === "replaced")
    return run.records.save(lapsed(entry.draft, "superseded", answer));
  if (!valid || entry.withdrawn === "gone") return run.records.save(lapsed(entry.draft, "interrupted", answer));
  if (entry.worker === "opening" && !state && (!signal || signal.kind === "withdrawn"))
    return tell(run, entry, unopenedNote());
  if (position !== "current") return tell(run, entry, interruptedNote());
  return recordChoice(run, entry, recovered(entry, state, signal), note);
}

function recordChoice(run: Run, entry: Entry, choice: Note | undefined, note?: Note) {
  if (choice && (note?.state !== choice.state || run.closed || entry.withdrawn === "interrupted"))
    return tell(run, entry, choice, choice.state === "revise" || choice.state === "recheck");
  if (entry.draft.choice && note?.state !== "blocked" && note?.state !== choice?.state)
    return tell(run, entry, interruptedNote());
  return tell(run, entry, note ?? interruptedNote());
}

const finish = (run: Run, entry: Entry, note?: Note) =>
  Effect.promise(() => run.serial(entry.context.sessionID, () => conclude(run, entry, note))).pipe(
    Effect.ensuring(Effect.sync(() => release(entry))),
    Effect.catchCause((cause) => retryRecovery(run, entry.context.sessionID, cause)),
    Effect.uninterruptible,
  );

const close = (run: Run) =>
  Effect.gen(function* () {
    run.closed = true;
    for (const entry of run.owned) yield* finish(run, entry);
  }).pipe(Effect.uninterruptible);

const isOpening = Schema.is(
  Schema.Struct({ formID: Form.ID, at: Schema.Int, reopened: Schema.optionalKey(Schema.Literal(true)) }),
);

async function openedAt(run: Run, { sessionID, formID }: Review) {
  const card = await run.promise(run.ctx.storage.get(openingKey(sessionID)));
  if (isOpening(card) && card.formID === formID) return { verified: card.at, first: card.reopened ? 0 : card.at };
}

async function open(run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  const current = snapshot(run.file, entry);
  if (!current || run.closed || !(await allowed(run, entry))) return false;
  if (!current.idle) return "mail";
  const other = await run.promise(run.api.list({ sessionID }));
  if (other.some((f) => f.metadata?.kind === "workflow")) return false;
  if (
    !isDeepStrictEqual(entry.before, await verifiedFlow(run, sessionID)) ||
    !isDeepStrictEqual(entry.draft, await run.records.read(sessionID))
  )
    return false;
  const at = await run.promise(Clock.currentTimeMillis);
  const reopened = !!entry.draft.opened;
  const draft = {
    ...entry.draft,
    opened: { idle: SessionMessage.ID.make(current.idle), at },
  };
  await run.records.save(draft);
  entry.draft = draft;
  if (run.closed || !(await allowed(run, entry))) return false;
  const now = snapshot(run.file, entry);
  if (!now) return false;
  if (now.idle !== current.idle) return now.idle ? "retry" : "mail";
  entry.open = true;
  const info = native(entry);
  const created = await run.promise(run.api.create(structuredClone(info)));
  entry.worker = "reviewing";
  if (!isDeepStrictEqual(info, created)) return false;
  const createdAt = Date.now();
  if ((await openedAt(run, draft)) === undefined)
    await run.promise(
      run.ctx.storage.set(openingKey(sessionID), { formID: info.id, at: createdAt, ...(reopened && { reopened }) }),
    );
  return !!snapshot(run.file, entry);
}

function verifiedReply(entry: Entry, state: Form.State | undefined, signal: Extract<Signal, { kind: "reply" }>) {
  if (!awaitingReply(entry) || (state?.status === "pending" && !entry.draft.choice)) return;
  return recoveredChoice(entry, state, signal);
}

const review = Effect.fn("workflow.review")(function* (run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  while (!entry.open) {
    entry.ready.closeUnsafe();
    yield* run.ctx.session.wait({ sessionID });
    const created = yield* Effect.promise(() => run.serial(sessionID, () => open(run, entry)));
    if (!created) return interruptedNote();
    if (created === "mail") yield* rest(entry);
  }
  const signal = yield* Deferred.await(entry.signal);
  if (signal.kind === "withdrawn") return signal.reason === "interrupted" ? withdrawnNote() : undefined;
  const state = yield* Effect.promise(() => lookup(run, entry, true));
  if (signal.kind === "cancelled")
    return state?.status === "cancelled" && state.message !== undefined
      ? withdrawnNote(state.message)
      : interruptedNote();
  const choice = verifiedReply(entry, state, signal);
  if (!choice) return interruptedNote();
  const saved = yield* Effect.promise(() =>
    run.serial(sessionID, async () => {
      if (
        !awaitingReply(entry) ||
        !(await allowed(run, entry)) ||
        historyState(run.file, entry) !== "current" ||
        !isDeepStrictEqual(entry.draft, await run.records.read(sessionID))
      )
        return false;
      entry.draft = await remember(run, entry, choice, signal);
      return true;
    }),
  ).pipe(Effect.uninterruptible);
  if (!saved) return;
  if (choice.kind === "run") return yield* onRun(run, entry, { at: entry.draft.answeredAt ?? signal.at, ...choice });
  yield* run.ctx.session.wait({ sessionID });
  return choiceNote(choice, !!entry.draft.editable);
});

function awaitingReply(entry: Entry) {
  return !entry.withdrawn && pending.get(entry.context.sessionID) === entry;
}

function timely(entry: Entry, at: number) {
  return entry.draft.opened && Number.isSafeInteger(at) && at >= entry.draft.opened.at;
}

const startWorker = (run: Run, entry: Entry, phase: "opening" | "recovering") => {
  entry.worker = phase;
  return review(run, entry).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("workflow: review failed", { sessionID: entry.context.sessionID, cause }).pipe(
            Effect.as(interruptedNote()),
          ),
    ),
    Effect.flatMap((note) => finish(run, entry, note)),
    Effect.forkIn(run.scope, { startImmediately: true }),
    Effect.asVoid,
  );
};

function make(
  run: Run,
  draft: Draft,
  items: readonly Item[],
  { summary, chosen = [] }: { summary?: string; chosen?: readonly string[] } = {},
): Entry {
  const { sessionID, messageID, callID: id, formID, input, busy, fenceID } = draft;
  return {
    ...offer(draft.before, draft.source, formID, summary, draft.editable),
    items,
    chosen,
    draft,
    context: { sessionID, messageID, id, agent: Agent.ID.make("collab") },
    busy,
    fenceID,
    input,
    signal: Deferred.makeUnsafe(),
    ready: Latch.makeUnsafe(),
    open: false,
    owner: run.owned,
  };
}

function register(run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  if (run.closed) throw new Error("Workflow review is unavailable.");
  const prior = pending.get(sessionID);
  entry.release = protect(sessionID, "workflow");
  run.owned.add(entry);
  if (prior) invalidate(sessionID, "replaced");
  pending.set(sessionID, entry);
}

type Listed = Awaited<ReturnType<typeof resolve>>;

async function stage(run: Run, entry: Entry, listed: Listed, previous: Review | undefined) {
  const { sessionID, formID } = entry.draft;
  keepPins(entry);
  await run.promise(check(run.ctx, entry.workflow));
  const now = await run.promise(run.ctx.session.get({ sessionID }));
  if (running(run, now, sessionID) !== entry.busy) throw new Error("Workflow proposal is no longer current.");
  await beforeOffer(run.file, entry.context);
  checkReplacement(run.file, previous, entry.context.messageID, entry.busy);
  if (previous?.state === "pending" && (!pending.has(sessionID) || edited(run.file, previous)))
    previous = await retire(run, previous);
  register(run, entry);
  try {
    await run.ships.offer(sessionID, formID, listed);
    await run.records.save(entry.draft);
    if (run.closed || !awaitingReply(entry)) throw new Error("Workflow review was interrupted.");
    return entry;
  } catch (error) {
    release(entry);
    if (previous?.state === "pending") {
      await run.records.save({ ...ref(previous), state: "superseded", delivery: "silent" });
      if (previous.opened) await cancel(run, previous);
    } else if ((await run.records.read(sessionID))?.formID === formID) {
      if (previous) await run.records.save(previous);
      else await run.records.remove(sessionID);
    }
    throw error;
  }
}

type Yes = { readonly yes: string; readonly ship?: true };

async function agree(run: Run, sessionID: Session.ID, busy: number, { yes, ship }: Yes) {
  const before = await verifiedFlow(run, sessionID);
  const row = await run.records.read(sessionID);
  const plan = row && original(run.file, row);
  if (!plan)
    throw new Error(
      `Not started. No offered plan is left to start, because none was offered here or you took it back. ${FRESH}`,
    );
  const shown = (await openedAt(run, row))?.verified;
  const vouch = async () => {
    const session = await run.promise(run.ctx.session.get({ sessionID }));
    if (run.closed || running(run, session, sessionID) !== busy || !sameLocation(run.ctx, row))
      throw new Error("Not started. This session moved, closed, stopped running or went on hold after that offer.");
    const spent = spentBy(run.file, row, session);
    if (spent) throw new Error(`Not started. ${spent}`);
    return heard(run.file, row, yes, shown);
  };
  const words = await vouch();
  if (plan.base !== (before?.rev ?? 0))
    throw new Error(`Not started. The running plan changed after you offered that one. ${FRESH}`);
  const listed = await resolve(plan.source);
  const draft: Draft = {
    ...ref(row),
    state: "pending",
    notice: SessionMessage.ID.create(),
    source: plan.source,
    busy,
    input: plan.input,
    ...(plan.editable && { editable: plan.editable, starts: 2 }),
    ...(before && { before }),
  };
  const entry = make(run, draft, plain(listed), { summary: plan.summary });
  if (!matches(entry, plan.part)) throw new Error(`Not started. The original plan doesn't match. ${FRESH}`);
  keepPins(entry);
  await run.promise(check(run.ctx, entry.workflow));
  const prepared = await run.notice.prepare(sessionID, before, entry.after).catch(() => "");
  const goes = ship ? entry.items.filter((item) => !item.ask && goable(item)).map(({ id }) => id) : [];
  const at = await run.promise(Clock.currentTimeMillis);
  if ((await vouch()).id !== words.id) throw new Error(`Not started. The newest message changed. ${FRESH}`);
  await run.ships.offer(sessionID, draft.formID, listed);
  await start(run, entry, { at, focus: false, goes, prepared, words }, () =>
    vouch().then(
      ({ id }) => (id === words.id ? "ready" : undefined),
      () => undefined,
    ),
  ).catch((error: unknown) => run.promise(Effect.logError("workflow: start from chat failed", error)));
  await verifiedFlow(run, sessionID);
  if ((await run.records.read(sessionID))?.state !== "approved")
    throw new Error("Not started. Something changed as it started, so read anything newer first.");
  return { rev: entry.after.rev, words };
}

const starts = (listed: Listed) =>
  listed
    .map((item) => {
      const start = !goable(item) ? "always asks" : item.ask ? "starts as Ask me" : "starts as Go";
      return `\nStep ${item.step} ${item.kind} ${item.target}: ${start}.`;
    })
    .join("");

function checkReplacement(file: string, previous: Review | undefined, messageID: string, busy: number) {
  if (!previous) return;
  if (previous.messageID === messageID) throw new Error("This workflow call was already registered.");
  if (previous.state === "starting" && delivery(file, previous, "approved") !== "admitted")
    throw new Error("Workflow approval delivery is uncertain. Do not start or retry.");
  if (previous.state !== "pending" && previous.state !== "dismissed") return;
  if (
    previous.state === "pending" &&
    !previous.opened &&
    !previous.choice &&
    previous.busy === busy &&
    pending.get(previous.sessionID)?.draft.formID === previous.formID
  )
    return;
  if (edited(file, previous)) return;
  if (previous.state === "pending" && settling(previous)) throw new Error(ANSWERED);
  if (previous.state !== "pending" || !yielded(file, previous))
    throw new Error("Wait for the user before replacing this workflow review.");
}

async function adopt(run: Run, entry: Entry) {
  const { sessionID, opened: shown } = entry.draft;
  entry.open = !!shown;
  if (!(await allowed(run, entry)) || !isDeepStrictEqual(entry.before, await run.readFlow(sessionID))) return false;
  const list = await run.promise(run.api.list({ sessionID }));
  if (list.some((item) => item.metadata?.kind === "workflow" && !recognized(entry, item))) return false;
  const state = shown && (await lookup(run, entry));
  const answer = state?.status === "answered" ? state.answer : restored(entry);
  const starts = !!answer && choose(entry, answer)?.kind === "run";
  if (state?.status === "cancelled" || (answer && (!shown || !starts))) return false;
  entry.open = !!state || starts;
  if (answer && shown) answered(entry, answer, await run.promise(Clock.currentTimeMillis));
  return !run.closed && !!snapshot(run.file, entry);
}

async function verifiedFlow(run: Run, root: string) {
  const row = await run.records.read(root);
  if (row && (row.state === "pending" ? edited(run.file, row) : unsettled(row))) {
    await reconcile(run, root, row);
    const current = await run.records.read(root);
    if (current?.state === "starting" && delivery(run.file, current, "approved") !== "admitted")
      throw new Error("Workflow approval delivery is uncertain. Do not start or retry.");
  }
  return run.readFlow(root);
}

async function reconcile(run: Run, root: string, row: Review | undefined) {
  if (!row || run.closed) return;
  const session = await run.promise(run.ctx.session.get({ sessionID: row.sessionID }).pipe(Effect.option));
  if (Option.isNone(session) || session.value.id !== root || !sameLocation(run.ctx, session.value.location)) return;
  if (row.state === "pending" && edited(run.file, row)) {
    await retire(run, row);
    return;
  }
  const owner = pending.get(root);
  if (owner) {
    if (owner.owner.has(owner) && (!owner.draft || sameLocation(run.ctx, owner.draft))) return;
    invalidate(root, "gone");
  }
  if (row.state === "starting") {
    if (delivery(run.file, row, "approved") !== "failed") {
      if (await resolveStart(run, row)) await run.started(root);
      return;
    }
    const { draft } = await rollback(run, row);
    await run.records.save(draft);
    return recoverDraft(run, draft);
  }
  if (row.state !== "pending") {
    if (unsettled(row)) await resend(run, row);
    return;
  }
  return recoverDraft(run, row);
}

function verifyOffer(row: Draft, ship: Ship | undefined) {
  const { steps, stake } = parse(row.source);
  const count = steps.reduce((n, step) => n + step.details.filter(shipped).length, 0);
  if (count !== (ship?.items.length ?? 0)) throw new Error("Workflow ship offer is missing or incomplete.");
  if (row.starts && (!stake || stake === "focus")) throw new Error("Invalid workflow stake.");
  if (row.input.recommend && (!row.starts || !row.input.ready)) throw new Error("Invalid workflow recommendation.");
  if (
    (row.editable && !row.starts) ||
    (row.edits !== undefined && (!row.editable || !row.choice || row.answeredAt === undefined))
  )
    throw new Error("Invalid edited start.");
}

function recoverChoice(row: Draft, ship: Ship): Draft {
  if (!ship.chosen) {
    if (ship.selection || (row.choice && startToken.test(row.choice.trim())))
      throw new Error("Missing workflow Go choices.");
    return row;
  }
  if (!row.starts && !ship.selection) return row.choice ? row : { ...row, choice: `run:${row.formID}` };
  const selection = ship.selection;
  if (!row.starts || !selection) throw new Error("Missing workflow start choice.");
  if (!row.choice) return { ...row, ...selection };
  if (row.choice !== selection.choice || row.answeredAt !== selection.answeredAt || row.edits !== selection.edits)
    throw new Error("Workflow start choice doesn't match.");
  return row;
}

async function recoverDraft(run: Run, saved: Draft) {
  let row = saved;
  let entry: Entry;
  try {
    const found = await run.ships.read(row.sessionID);
    const ship = found?.form === row.formID ? found : undefined;
    if (ship?.selection?.edits !== undefined) row = { ...row, edits: ship.selection.edits };
    if (ship) row = recoverChoice(saved, ship);
    verifyOffer(row, ship);
    entry = make(run, row, plain(ship?.items ?? []), {
      summary: original(run.file, row)?.summary,
      chosen: ship?.chosen,
    });
    if (row.edits !== undefined && choose(entry, restored(entry)!)?.kind !== "run")
      throw new Error("Invalid stored edits.");
    if (row !== saved) await run.records.save(row);
  } catch (error) {
    await run.promise(Effect.logError("workflow: could not verify stored plan", error));
    if (row.opened) await cancel(run, row);
    await tell(run, row, interruptedNote());
    return;
  }
  if (!sameLocation(run.ctx, saved)) {
    await run.records.save(lapsed(row, "superseded"));
    return;
  }
  register(run, entry);
  let live = false;
  try {
    live = await adopt(run, entry);
    if (live) return entry;
    await conclude(run, entry);
  } finally {
    if (!live) release(entry);
  }
}

const recoverOnce = (run: Run, root: string) =>
  Effect.gen(function* () {
    const live = yield* Effect.tryPromise(() =>
      run.serial(root, async () => reconcile(run, root, await run.records.read(root))),
    );
    if (live) yield* startWorker(run, live, "recovering");
  });

const retryRecovery = (run: Run, root: string, cause: unknown): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* Effect.logError("workflow: could not settle review", { root, cause });
    if (run.closed) return;
    yield* recoverOnce(run, root).pipe(
      Effect.retry({ times: 3, schedule: Schedule.exponential("250 millis") }),
      Effect.catch((error) => Effect.logError("workflow: could not reconcile review", { root, error })),
      Effect.forkIn(run.scope),
    );
  });

const recoverRoot = (run: Run, root: string) =>
  recoverOnce(run, root).pipe(Effect.catch((error) => retryRecovery(run, root, error)));

const recover = (run: Run) =>
  Effect.gen(function* () {
    const rows = yield* Effect.promise(() => run.scan(reviewKey("")));
    for (const { key, value } of rows) {
      if (typeof value !== "object" || !value || !("state" in value)) continue;
      if (!unsettled(value)) continue;
      const root = key.slice(reviewKey("").length);
      const session = yield* run.ctx.session.get({ sessionID: Session.ID.make(root) }).pipe(Effect.option);
      if (Option.isSome(session) && !sameLocation(run.ctx, session.value.location))
        yield* run.api.list({ sessionID: root }).pipe(Effect.ignore, Effect.forkIn(run.scope));
      else yield* recoverRoot(run, root);
    }
  });

export const consent = Effect.fn("workflow.consent")(function* (ctx: Plugin.Context, store: Store, notice: Started) {
  const api = ctx.session.form;
  const scope = yield* Scope.Scope;
  const owned = new Set<Entry>();
  const run: Run = { ...store, ctx, api, scope, notice, owned, closed: false };
  const activate = Effect.gen(function* () {
    yield* Effect.addFinalizer(() => close(run));
    yield* watch(run);
    yield* recover(run);

    yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
      Effect.gen(function* () {
        const entry = pending.get(sessionID);
        if (run.closed || (entry && entry.owner !== owned)) return;
        if (!entry) {
          if (!reviewing(run.file, sessionID) || [...owned].some(({ draft }) => draft.sessionID === sessionID)) return;
          yield* ctx.session
            .wait({ sessionID })
            .pipe(Effect.andThen(recoverRoot(run, sessionID)), Effect.ignoreCause, Effect.forkIn(scope));
        } else if (entry.worker) entry.ready.openUnsafe();
        else yield* startWorker(run, entry, "opening");
      }),
    );
  });

  const explained = Effect.catchCause((cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.fail(new Tool.Error({ message: String(Cause.squash(cause)) })),
  );
  const propose = (context: Tool.Context, input: Propose) =>
    Effect.gen(function* () {
      const { sessionID } = context;
      const session = yield* ctx.session.get({ sessionID });
      const busy = running(run, session, sessionID);
      if (context.agent !== "collab" || busy === undefined)
        return yield* new Tool.Error({ message: "Only a running top-level Collab can propose a workflow." });
      const ready = input.ready === true;
      const listed = yield* Effect.promise(() => resolve(vet(input.propose)));
      const entry = yield* Effect.promise(() =>
        run.serial(sessionID, async () => {
          const before = await verifiedFlow(run, sessionID);
          if (run.closed) throw new Error("Workflow review is unavailable.");
          const previous = await run.records.read(sessionID);
          checkReplacement(run.file, previous, context.messageID, busy);
          const shown =
            previous?.state === "pending" && previous.opened && !edited(run.file, previous)
              ? previous.source
              : undefined;
          const source = latest(input.propose, shown);
          const summary = await routePlan(sessionID, source);
          const { directory, workspaceID } = session.location;
          const draft: Draft = {
            state: "pending",
            starts: 2,
            sessionID,
            messageID: context.messageID,
            callID: context.id,
            formID: Form.ID.create(),
            notice: SessionMessage.ID.create(),
            directory,
            ...(workspaceID && { workspaceID }),
            busy,
            input,
            source,
            fenceID: context.messageID,
            ...(before && { before }),
            sequence: atCall(run.file, context).sequence,
          };
          const plan = offer(before, source, draft.formID, summary);
          const seats = plan.workflow.seats.length ? editable(run.file, sessionID, plan) : [];
          const capable = seats.length ? { ...draft, editable: Schema.decodeUnknownSync(Editable)(seats) } : draft;
          return stage(run, make(run, capable, plain(listed), { summary }), listed, previous);
        }),
      ).pipe(Effect.uninterruptible);
      return {
        content: `Queued Workflow review with ${input.recommend ? "Lock in (Focus)" : ready ? "the normal start" : "Double-check"} recommended. End the turn now. Answer any question from the user directly. Flag warnings the card omits, then point to it in one short line. Don't repeat the plan or ask another question. Nothing runs until the user starts it. A clear yes in chat starts it normally with \`yes\`.${starts(listed)}`,
        metadata: { handoff: "workflow", workflow: structuredClone(entry.workflow) },
      };
    }).pipe(explained);
  const accept = ({ agent, sessionID }: Tool.Context, input: Yes) =>
    Effect.gen(function* () {
      const busy = running(run, yield* ctx.session.get({ sessionID }), sessionID);
      if (agent !== "collab" || busy === undefined)
        return yield* new Tool.Error({ message: "Only a running top-level Collab can start a workflow." });
      const { rev, words } = yield* Effect.promise(() =>
        run.serial(sessionID, () => agree(run, sessionID, busy, input)),
      ).pipe(Effect.uninterruptible);
      const next = project(run.file, sessionID).held
        ? `Project snoozing. ${warning}`
        : "Carry on from the approval notice.";
      return {
        content: `Started rev ${rev}. In your next message, tell the user you took "${words.text}" (${words.id}) as their yes. ${next}`,
      };
    }).pipe(explained);
  const withdraw = (sessionID: string) =>
    run.serial(sessionID, async () => {
      await verifiedFlow(run, sessionID);
      const row = await run.records.read(sessionID);
      if (row?.state !== "pending") return false;
      if (settling(row)) throw new Error(ANSWERED);
      await recall(run, row);
      invalidate(sessionID, "user");
      await run.records.remove(sessionID);
      return true;
    });
  const discard = async (sessionID: string) => {
    const row = await run.records.read(sessionID);
    if (row?.state !== "pending") return;
    await retire(run, row, true);
  };
  return { activate, propose, accept, withdraw, discard, verifiedFlow: (root: string) => verifiedFlow(run, root) };
});
