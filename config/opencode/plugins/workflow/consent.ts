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
import { atCall, follows, protect } from "../mail/admission.ts";
import { opened } from "../mail/store.ts";
import { barred, frozen, humanInput, humanUser } from "../sessions/hold.ts";
import { content } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import {
  blockedNote,
  choiceNote,
  decision,
  form,
  interruptedNote,
  late,
  lateNote,
  latest,
  offer,
  routine,
  submitted,
  submittedPlan,
  trace,
  urgent,
  withdrawnNote,
  type Message,
  type Note,
  type Offer,
  type Propose,
  type Start,
} from "./offer.ts";
import {
  admitted,
  delivery,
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
import { ReviewMarker, type Proposal } from "./rpc.ts";
import { completed, driveGrant, revokeDrive, utc, type Flow } from "./state.ts";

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
  started: (root: string, hadDrive: boolean, flow: Flow | undefined) => Promise<void>;
};
type Started = {
  readonly prepare: (top: string, before: Flow | undefined, after: Flow) => Promise<string>;
  readonly format: (
    top: string,
    after: Flow,
    start: { readonly mode: Start; readonly driveRevoked: boolean },
    prepared: string,
  ) => string;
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
  release?: () => void;
  owner: Set<Entry>;
  draft: Draft;
  signal: Deferred.Deferred<Signal>;
  ready: Latch.Latch;
  open: boolean;
  worker?: boolean;
  withdrawn?: Withdraw;
  reply?: { readonly kind: Start; readonly seq: number; readonly at: number };
  driveRevoked?: boolean;
};

type Revocation = { readonly seq: number; readonly at: number; readonly iso: string };
type DriveClock = { seq: number; revoked: Map<string, Revocation> };

const OFFERS = Symbol.for("opencode.workflow.offers");
const DRIVE_CLOCK = Symbol.for("opencode.workflow.driveClock");
const host = globalThis as typeof globalThis & { [OFFERS]?: Map<string, Entry>; [DRIVE_CLOCK]?: DriveClock };
const pending = (host[OFFERS] ??= new Map());
const driveClock: DriveClock = (host[DRIVE_CLOCK] ??= { seq: 0, revoked: new Map() });

export function activeDrive(file: string, root: string, flow: Flow | undefined) {
  const grant = driveGrant(root, flow);
  if (!grant) return undefined;
  return admitted(file, root, grant) ? grant : undefined;
}

export function recordDriveRevoked(root: string, at: number, iso: string) {
  const seq = ++driveClock.seq;
  driveClock.revoked.set(root, { seq, at, iso });
  let hit = false;
  const entry = pending.get(root);
  if (entry?.reply?.kind === "drive" && !entry.driveRevoked) {
    entry.driveRevoked = true;
    hit = true;
  }
  return hit;
}

export function clearDriveRevoked(root: string) {
  driveClock.revoked.delete(root);
}

function revokedSince(root: string, entry: Entry) {
  const last = driveClock.revoked.get(root);
  if (entry.driveRevoked) return last?.iso ?? utc();
  if (!last || !entry.reply) return undefined;
  return last.seq > entry.reply.seq || last.at >= entry.reply.at ? last.iso : undefined;
}

function sameBase(a: Flow | undefined, b: Flow | undefined) {
  if (!a || !b) return a === b;
  const { drive: _a, ...left } = a;
  const { drive: _b, ...right } = b;
  return isDeepStrictEqual(left, right);
}

function applyRun(sessionID: string, entry: Entry, mode: Start, notice: string): { flow: Flow; driveRevoked: boolean } {
  const { after, context } = entry;
  if (mode !== "drive" || !after.approval || completed(after)) return { flow: after, driveRevoked: false };
  const at = utc();
  const revoked = revokedSince(sessionID, entry);
  if (revoked) {
    return {
      flow: { ...after, drive: { root: sessionID, approval: after.approval, at, notice, call: context.id, revoked } },
      driveRevoked: true,
    };
  }
  return {
    flow: { ...after, drive: { root: sessionID, approval: after.approval, at, notice, call: context.id } },
    driveRevoked: false,
  };
}

export function invalidate(root: string, reason: Withdraw) {
  const entry = pending.get(root);
  if (!entry) return;
  if (entry.worker) drop(entry, reason);
  else release(entry, reason);
}

const ANSWERED = "The user already answered this workflow review. End the turn so that answer applies.";

function settling(row: Draft) {
  const entry = pending.get(row.sessionID);
  return !!row.choice || (!!entry && Deferred.isDoneUnsafe(entry.signal));
}

export async function rebase(root: string, records: Store["records"], flow: Flow | undefined) {
  const row = await records.read(root);
  if (row?.state !== "pending") return;
  if (!flow)
    throw new Error(
      settling(row)
        ? ANSWERED
        : "A plan is still waiting for the user, so nothing was changed. Call workflow({ withdraw: true }) to take that plan back, or finish the active workflow after the user answers.",
    );
  if (flow.rev !== row.before?.rev || flow.approval !== row.before.approval) return;
  const draft = { ...row, before: flow };
  const entry = pending.get(root);
  if (entry) Object.assign(entry, offer(flow, draft.source, draft.formID), { draft });
  await records.save(draft);
}

function forms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & { form: Forms } {
  return "form" in session;
}

const messagesFromFence = (includePark: boolean) => `
  SELECT s.time_busy AS busy, s.time_idle AS at, s.title, s.metadata,
    s.time_compacting IS NOT NULL AS compacting,
    s.time_idle >= s.time_busy AND s.time_suspended IS NULL AND s.idle_outcome = 'succeeded' AS ready,
    s.time_idle >= s.time_busy AND s.time_suspended IS NULL AND s.time_compacting IS NULL AND NOT s.doorbell AS resting,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id) AS queued,
    json_object('id', m.id, 'type', m.type, 'agent', m.data ->> '$.agent', 'outcome', m.data ->> '$.outcome',
      'metadata', m.data -> '$.metadata', 'content', json(${content("m")})) AS message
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
  if (!entry || !busy || !sameBase(entry.before, flow)) return;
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
           WHERE session_id = ?1 AND seq > ?2 AND type = 'synthetic' AND data ->> '$.metadata.urgent' = 1
         UNION ALL SELECT payload -> '$.metadata' FROM session_inbox
           WHERE session_id = ?1 AND type = 'synthetic' AND payload ->> '$.metadata.urgent' = 1`,
      )
      .all(sessionID, sequence)
      .some(({ metadata }) => urgent(sessionID, JSON.parse(metadata))),
  );
}

function throughMail(
  entry: Entry,
  { messages, inbox, busy, resting }: { messages: Message[]; inbox: Input[]; busy: number; resting: boolean },
) {
  const letter = ({ type, metadata }: Input) => type === "synthetic" && urgent(entry.context.sessionID, metadata);
  const index = messages.findIndex(letter);
  if (index < 0 && !inbox.some(letter)) return;
  const before = index < 0 ? messages : messages.slice(0, index);
  const ended = [...messages.slice(before.length), ...inbox].some(
    ({ id, type, metadata }) =>
      type === "move" || type === "location-switched" || (type === "user" && fromUser(id, metadata)),
  );
  if (ended || !trace(entry, before, busy, true)) return { ended: true };
  return { idle: resting ? messages.findLast(({ type }) => type === "idle")?.id : undefined };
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
    const mail = throughMail(entry, { messages, inbox, busy, resting: !!resting });
    if (mail) return "ended" in mail ? undefined : mail;
    if (compacting) return;
    if (inbox.some(({ id, type, metadata }) => type !== "synthetic" || !routine(sessionID, id, metadata))) return;
    const queued = inbox.length > 0;
    const state = trace(entry, messages, busy, queued);
    if (!state) return;
    if (queued) return { idle: undefined };
    if (ready && state.idle) return { idle: state.idle };
    if (!ready && (!state.idle || (state.mailed && at >= busy))) return { idle: undefined };
  });
}

const handoff = Schema.is(
  Schema.Struct({ handoff: Schema.Literal("workflow"), workflow: Schema.Struct({ id: Form.ID }) }),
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
    if (messages.slice(call + 1).some((message) => message.type === "location-switched" || proposed(message)))
      return "superseded";
    return { messages, call, quiet: !!ready && !compacting && !queued };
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

const check = Effect.fn("workflow.check")(function* (ctx: Plugin.Context, workflow: Proposal) {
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
    if (why) return yield* new Tool.Error({ message: `Step ${n}: ${why}. Revise the plan and propose again.` });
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
    if (item.type === "synthetic" && routine(sessionID, inboxID, item.payload.metadata)) return;
    if (late(entry, { type: item.type, metadata: item.payload.metadata })) return;
    if (item.type === "user" && fromUser(inboxID, item.payload.metadata)) return drop(entry, "user");
  }
  if (GONE_EVENTS.has(event.type)) return drop(entry, "gone");
  if (FORM_EVENTS.has(event.type)) return onForm(entry, event);
  if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return;
  if (!yielded(run.file, entry.draft)) drop(entry, "interrupted");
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
  if (!Deferred.doneUnsafe(entry.signal, Effect.succeed({ kind: "reply", answer, at }))) return;
  const choice = decision(entry.workflow, answer);
  if (choice?.kind === "run" || choice?.kind === "drive")
    entry.reply = { kind: choice.kind, seq: ++driveClock.seq, at };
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
  return form(entry.context, entry.workflow, entry.input.ready === true);
}

async function lookup(run: Run, entry: Entry, signalled = false) {
  const { sessionID, formID } = entry.draft;
  const detail = await run.promise(
    (signalled ? formState(run.api, { sessionID, formID }) : run.api.get({ sessionID, formID })).pipe(Effect.option),
  );
  if (Option.isNone(detail)) return;
  const { state, ...stored } = detail.value;
  if (isDeepStrictEqual(native(entry), stored)) return state;
}

async function allowed(run: Run, entry: Entry | Draft) {
  const { sessionID } = "draft" in entry ? entry.draft : entry;
  const session = await run.promise(run.ctx.session.get({ sessionID }).pipe(Effect.option));
  return Option.isSome(session) && session.value.id === sessionID && eligible(run, session.value);
}

async function tell(run: Run, entry: Entry | Draft, note: Note, interrupted = false) {
  const draft = "draft" in entry ? entry.draft : entry;
  const outcome = { ...ref(draft), state: note.state, ...(interrupted && { interrupted: true as const }) };
  const row: Result = {
    ...outcome,
    delivery: "sending",
    ...(["delayed", "revise"].includes(note.state) ? { intent: note.text } : {}),
  };
  await run.records.save(row);
  const valid = await allowed(run, entry);
  const seen = valid ? history(run.file, draft) : undefined;
  if (seen === "superseded") return run.records.save({ ...ref(draft), state: "superseded", delivery: "silent" });
  if (!seen || (note.resume === false ? !seen.quiet : run.closed))
    return run.records.save({ ...row, delivery: "silent" });
  if (note.state !== "interrupted" && (!("draft" in entry) || submitted(entry, seen.messages) === undefined))
    return run.records.save({ ...ref(draft), state: "interrupted", delivery: "silent" });
  await run.records
    .send(draft, note)
    .catch((error: unknown) => run.promise(Effect.logError("workflow: notice failed", error)));
  await confirmNotice(run, row);
}

async function confirmNotice(run: Run, row: Result) {
  const result = delivery(run.file, row, row.state);
  const { intent, ...settled } = row;
  if (result !== row.delivery) await run.records.save({ ...(result === "admitted" ? settled : row), delivery: result });
  if (result === "unknown") throw new Error("Workflow notice delivery remains uncertain.");
}

async function start(run: Run, entry: Entry, reply: { mode: Start; idle: string }, prepared: string) {
  const { draft } = entry;
  const { sessionID } = draft;
  const base = await run.readFlow(sessionID);
  if (!isDeepStrictEqual(draft, await run.records.read(sessionID)) || !sameBase(base, entry.before)) return;
  const verify = async () => {
    if (run.closed) return "mail";
    if (!(await allowed(run, entry))) return;
    const current = snapshot(run.file, entry);
    if (current) return current.idle === reply.idle ? "ready" : "mail";
  };
  const initial = await verify();
  if (initial !== "ready") return initial;
  const hadDrive = !!activeDrive(run.file, sessionID, base);
  const { flow, driveRevoked } = applyRun(sessionID, entry, reply.mode, draft.notice);
  const text = run.notice.format(sessionID, flow, { mode: reply.mode, driveRevoked }, prepared);
  const starting: Starting = { ...draft, state: "starting", ...(base && { before: base }) };
  await run.records.save(starting);
  let checked = await verify();
  if (checked === "ready") {
    await run.save(sessionID, flow);
    checked = await verify();
  }
  if (checked === "mail") {
    await run.save(sessionID, base);
    await run.records.save(draft);
    return "mail";
  }
  try {
    if (checked !== "ready") return;
    drop(entry, "settled");
    await run.records.send(draft, { state: "approved", description: `Approved workflow rev ${flow.rev}`, text });
  } finally {
    drop(entry, "settled");
    if (await resolveStart(run, starting)) await run.started(sessionID, hadDrive, flow);
  }
}

async function resolveStart(run: Run, row: Starting) {
  const result = delivery(run.file, row, "approved");
  if (result === "unknown") throw new Error("Workflow approval delivery remains uncertain.");
  if (result === "admitted") {
    await run.records.save({ ...ref(row), state: "approved", delivery: result });
    return true;
  }
  const entry = make(run, { ...row, state: "pending" });
  const flow = await run.readFlow(row.sessionID);
  if (flow?.approval === row.formID) {
    if (!sameBase(flow, entry.after)) throw new Error("Unconfirmed workflow changed before rollback.");
    const before =
      row.before && flow.drive?.revoked ? revokeDrive(row.sessionID, row.before, flow.drive.revoked) : row.before;
    await run.save(row.sessionID, before);
  }
  await tell(run, entry, interruptedNote());
  return false;
}

const rest = (entry: Entry) => entry.ready.await.pipe(Effect.timeoutOption("1 second"), Effect.asVoid);

const onRun = Effect.fn("workflow.run")(function* (run: Run, entry: Entry, mode: Start) {
  const { sessionID } = entry.context;
  while (true) {
    entry.ready.closeUnsafe();
    yield* run.ctx.session.wait({ sessionID });
    const current = snapshot(run.file, entry);
    if (!current || run.closed) return interruptedNote();
    if (!current.idle) {
      yield* rest(entry);
      continue;
    }
    const failure = yield* check(run.ctx, entry.workflow).pipe(
      Effect.as(undefined),
      Effect.catch((error) =>
        Effect.succeed(
          error instanceof Tool.Error ? error.message : "Could not verify the approved agents and models.",
        ),
      ),
    );
    if (failure) {
      const now = snapshot(run.file, entry);
      if (!now || run.closed) return interruptedNote();
      if (now.idle !== current.idle) continue;
      return blockedNote(failure);
    }
    const prepared = yield* Effect.tryPromise(() => run.notice.prepare(sessionID, entry.before, entry.after)).pipe(
      Effect.orElseSucceed(() => ""),
    );
    const { idle } = current;
    const result = yield* Effect.promise(() =>
      run.serial(sessionID, () => start(run, entry, { mode, idle }, prepared)),
    ).pipe(Effect.uninterruptible);
    if (result === "mail") continue;
    return;
  }
});

function release(entry: Entry, reason: Withdraw = "settled") {
  drop(entry, reason);
  entry.owner.delete(entry);
  entry.release?.();
}

function recoveredChoice(entry: Entry, state: Form.State | undefined, signal: Signal | undefined) {
  const given = signal?.kind === "reply" && !state ? signal.answer : undefined;
  const answer = state?.status === "answered" ? state.answer : given;
  const q0 = entry.draft.choice;
  if (signal?.kind === "cancelled") return;
  if (signal?.kind === "reply" && (!timely(entry, signal.at) || (state && !isDeepStrictEqual(signal.answer, answer))))
    return;
  if (q0 && state && !isDeepStrictEqual(answer, { q0 })) return;
  return decision(entry.workflow, answer ?? { q0: q0 ?? "" });
}

function recovered(entry: Entry, state: Form.State | undefined, signal: Signal | undefined): Note | undefined {
  const choice = recoveredChoice(entry, state, signal);
  if (!choice || choice.kind === "run" || choice.kind === "drive") return;
  const note = choiceNote(choice);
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

async function retire(run: Run, row: Draft) {
  const { sessionID, formID } = row;
  await cancel(run, row);
  const form = await run.promise(run.api.get({ sessionID, formID }).pipe(Effect.option));
  if (Option.isSome(form) && form.value.state.status === "answered" && !edited(run.file, row))
    throw new Error(ANSWERED);
  invalidate(sessionID, "user");
  await run.records.save({ ...ref(row), state: "superseded", delivery: "silent" });
}

async function outstanding(run: Run, entry: Entry) {
  const { draft } = entry;
  const saved = await run.records.read(draft.sessionID);
  if (saved?.state === "starting" && saved.formID === draft.formID) {
    await resolveStart(run, saved);
    return false;
  }
  if (saved && (saved.formID !== draft.formID || saved.state !== "pending")) {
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

async function resumable(run: Run, entry: Entry, { position, signal }: Settlement) {
  if (position !== "current" || !snapshot(run.file, entry)) return false;
  if (!signal) return true;
  const choice = recoveredChoice(entry, undefined, signal);
  if (signal.kind !== "reply" || (choice?.kind !== "run" && choice?.kind !== "drive")) return false;
  const { q0 } = signal.answer;
  if (!entry.draft.choice && typeof q0 === "string") await run.records.save({ ...entry.draft, choice: q0 });
  return true;
}

async function conclude(run: Run, entry: Entry, note?: Note) {
  if (!run.owned.has(entry)) return;
  const { draft } = entry;
  const saved = await outstanding(run, entry);
  if (saved === false) return;
  const valid = await allowed(run, entry);
  if (!saved && (!valid || entry.withdrawn === "gone")) return;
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
  if (position === "superseded" || entry.withdrawn === "user" || entry.withdrawn === "replaced")
    return run.records.save({ ...ref(draft), state: "superseded", delivery: "silent" });
  if (!valid || entry.withdrawn === "gone")
    return run.records.save({ ...ref(draft), state: "interrupted", delivery: "silent" });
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

async function open(run: Run, entry: Entry) {
  const { sessionID } = entry.context;
  const current = snapshot(run.file, entry);
  if (!current || run.closed || !(await allowed(run, entry))) return false;
  if (!current.idle) return "mail";
  const other = await run.promise(run.api.list({ sessionID }));
  if (other.some((f) => f.metadata?.kind === "workflow")) return false;
  if (
    !sameBase(entry.before, await verifiedFlow(run, sessionID)) ||
    !isDeepStrictEqual(entry.draft, await run.records.read(sessionID))
  )
    return false;
  const at = await run.promise(Clock.currentTimeMillis);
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
  return isDeepStrictEqual(info, created) && !!snapshot(run.file, entry);
}

function verifiedReply(entry: Entry, state: Form.State | undefined, signal: Extract<Signal, { kind: "reply" }>) {
  const { q0 } = signal.answer;
  const recorded =
    entry.draft.choice === q0 ||
    !state ||
    (state.status === "answered" && isDeepStrictEqual(state.answer, signal.answer));
  if (!timely(entry, signal.at) || !recorded || !awaitingReply(entry)) return;
  const choice = decision(entry.workflow, signal.answer);
  if (choice && typeof q0 === "string") return { choice, q0 };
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
  const reply = verifiedReply(entry, state, signal);
  if (!reply) return interruptedNote();
  const { choice, q0 } = reply;
  const saved = yield* Effect.promise(() =>
    run.serial(sessionID, async () => {
      if (
        !awaitingReply(entry) ||
        !(await allowed(run, entry)) ||
        historyState(run.file, entry) !== "current" ||
        !isDeepStrictEqual(entry.draft, await run.records.read(sessionID))
      )
        return false;
      const draft = { ...entry.draft, choice: q0 };
      await run.records.save(draft);
      entry.draft = draft;
      return true;
    }),
  ).pipe(Effect.uninterruptible);
  if (!saved) return;
  if (choice.kind === "run" || choice.kind === "drive") return yield* onRun(run, entry, choice.kind);
  yield* run.ctx.session.wait({ sessionID });
  return choiceNote(choice);
});

function awaitingReply(entry: Entry) {
  return !entry.withdrawn && pending.get(entry.context.sessionID) === entry;
}

function timely(entry: Entry, at: number) {
  return entry.draft.opened && Number.isSafeInteger(at) && at >= entry.draft.opened.at;
}

const startWorker = (run: Run, entry: Entry) => {
  entry.worker = true;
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

function make(run: Run, draft: Draft): Entry {
  const { sessionID, messageID, callID: id, formID, input, busy, fenceID } = draft;
  return {
    ...offer(draft.before, draft.source, formID),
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

async function stage(run: Run, entry: Entry, previous: Review | undefined) {
  const { sessionID, formID } = entry.draft;
  await run.promise(check(run.ctx, entry.workflow));
  const now = await run.promise(run.ctx.session.get({ sessionID }));
  if (running(run, now, sessionID) !== entry.busy) throw new Error("Workflow proposal is no longer current.");
  if (previous?.state === "pending" && !pending.has(sessionID)) await retire(run, previous);
  checkReplacement(run.file, previous, entry.context.messageID, entry.busy);
  register(run, entry);
  try {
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
  const { sessionID, opened: shown, choice: q0 } = entry.draft;
  entry.open = !!shown;
  if (!(await allowed(run, entry)) || !sameBase(entry.before, await run.readFlow(sessionID))) return false;
  const list = await run.promise(run.api.list({ sessionID }));
  if (list.some((item) => item.metadata?.kind === "workflow" && !isDeepStrictEqual(item, native(entry)))) return false;
  const state = shown && (await lookup(run, entry));
  const answer = state?.status === "answered" ? state.answer : q0 ? { q0 } : undefined;
  const kind = answer && decision(entry.workflow, answer)?.kind;
  if (state?.status === "cancelled" || (answer && kind !== "run" && kind !== "drive")) return false;
  entry.open = !!state || kind === "run";
  if (!state && kind === "drive") {
    const { choice: _, ...draft } = entry.draft;
    await run.records.save(draft);
    entry.draft = draft;
  } else if (answer && shown) answered(entry, answer, shown.at);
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
  const { file } = run;
  if (!row || run.closed) return;
  const session = await run.promise(run.ctx.session.get({ sessionID: row.sessionID }).pipe(Effect.option));
  if (Option.isNone(session) || session.value.id !== root || !sameLocation(run.ctx, session.value.location)) return;
  if (row.state === "pending" && edited(file, row)) return retire(run, row);
  const owner = pending.get(root);
  if (owner) {
    if (owner.owner.has(owner) && (!owner.draft || sameLocation(run.ctx, owner.draft))) return;
    invalidate(root, "gone");
  }
  if (row.state === "starting") {
    if (await resolveStart(run, row))
      await run.started(root, !!activeDrive(file, root, row.before), await run.readFlow(root));
    return;
  }
  if (row.state !== "pending") {
    if (unsettled(row)) await confirmNotice(run, row);
    return;
  }
  return recoverDraft(run, row);
}

async function recoverDraft(run: Run, row: Draft) {
  if (!sameLocation(run.ctx, row)) {
    await run.records.save({ ...ref(row), state: "superseded", delivery: "silent" });
    return;
  }
  let entry: Entry;
  try {
    entry = make(run, row);
  } catch (error) {
    await run.promise(Effect.logError("workflow: could not verify stored plan", error));
    if (row.opened) await cancel(run, row);
    await tell(run, row, interruptedNote());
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
    if (live) yield* startWorker(run, live);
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
  if (!forms(ctx.session)) return yield* Effect.die(new Error("Workflow requires session forms."));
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
        else yield* startWorker(run, entry);
      }),
    );
  });

  const propose = (context: Tool.Context, input: Propose) =>
    Effect.gen(function* () {
      const { sessionID } = context;
      const session = yield* ctx.session.get({ sessionID });
      const busy = running(run, session, sessionID);
      if (context.agent !== "collab" || busy === undefined)
        return yield* new Tool.Error({ message: "Only a running top-level Collab can propose a workflow." });
      const ready = input.ready === true;
      const entry = yield* Effect.promise(() =>
        run.serial(sessionID, async () => {
          const before = await verifiedFlow(run, sessionID);
          if (run.closed) throw new Error("Workflow review is unavailable.");
          const previous = await run.records.read(sessionID);
          checkReplacement(run.file, previous, context.messageID, busy);
          const open = previous?.state === "pending" && !edited(run.file, previous) ? previous.source : undefined;
          const source = latest(input.propose, open);
          const { directory, workspaceID } = session.location;
          const queued = make(run, {
            state: "pending",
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
          });
          return stage(run, queued, previous);
        }),
      ).pipe(Effect.uninterruptible);
      return {
        content: `Queued Workflow review with ${ready ? "Run" : "Double-check"} recommended. End the turn now. Nothing starts until the user selects Run or Drive. Do not ask a separate question or repeat the plan.`,
        metadata: { handoff: "workflow", workflow: structuredClone(entry.workflow) },
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.fail(new Tool.Error({ message: String(Cause.squash(cause)) })),
      ),
    );
  const withdraw = (sessionID: string) =>
    run.serial(sessionID, async () => {
      await verifiedFlow(run, sessionID);
      const row = await run.records.read(sessionID);
      if (row?.state !== "pending") return false;
      if (settling(row)) throw new Error(ANSWERED);
      await retire(run, row);
      return true;
    });
  return { activate, propose, withdraw, verifiedFlow: (root: string) => verifiedFlow(run, root) };
});
