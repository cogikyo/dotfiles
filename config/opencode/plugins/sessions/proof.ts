import type { Database } from "bun:sqlite";
import type { Plugin } from "@opencode/plugin";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { proven } from "../mail/control.ts";
import { Input as LetterInput, matchesInput, notify } from "../mail/letter.ts";
import { leveled, mailable, open, read, type Ledger } from "../mail/mail.ts";
import { origin, type Receipt, type Receipts } from "../mail/receipts.ts";
import { send } from "../mail/server.ts";
import { bounded, current, historyLimit, opened } from "../mail/store.ts";
import { sameEnvelope } from "../mail/transcript.ts";
import { halts } from "./hold.ts";
import { inventory } from "./inventory.ts";
import { handoff, proofName, type Park, type Wake } from "./park.ts";
import { active, eligible, standsBy } from "./roles.ts";
import { read as snoozes } from "./snooze/ledger.ts";
import { cycles } from "./snooze/roster.ts";

type Dependency = Extract<Wake, { kind: "dependency" }>;
type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
const Handoff = Schema.Struct({ sent: Schema.Finite, seq: Schema.Int });
export type Handoff = typeof Handoff.Type;

export function cutoff(file: string, session: Session): Handoff {
  const previous = session.metadata?.parkHandoff;
  const last = Schema.is(Handoff)(previous) ? previous : undefined;
  const tail = opened(file, (db) =>
    db
      .query<{ seq: number }, [string]>(
        "SELECT seq FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(session.id),
  );
  return { seq: Math.max(last?.seq ?? 0, tail?.seq ?? 0), sent: Math.max(last?.sent ?? 0, Date.now()) };
}

const route = `
  SELECT status, next_due_at AS due, run_count AS runs, last_message_id AS message,
    last_run_at AS ran, last_outcome AS outcome, state -> '$.proof' AS proof,
    state -> '$.failure' AS failure, time_updated AS updated, failures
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
  proof: string | null;
  failure: string | null;
};

function lookup(file: string, id: string, wake: Dependency) {
  const { automation } = wake;
  if (!automation) return;
  return opened(file, (db) =>
    db.query<Route, [string, string, string, string]>(route).get(automation, id, proofName, wake.on),
  );
}

const reachable = (session: Session) =>
  eligible(session) &&
  mailable(session) &&
  !session.revert &&
  !session.id.startsWith("ses_aut_") &&
  !session.metadata?.automation;

export class StoppedBlocker extends Error {}

export async function blocker(ctx: Plugin.Context, file: string, id: string, on: string) {
  if (!on.startsWith("ses_") || on === id) throw new Error("session_park: blocked.on must be another session ID");
  const { roots } = inventory(file);
  if (!roots.has(id) || !roots.has(on)) throw new Error("session_park: blocked requires two visible open roots");
  if (opened(file, (db) => cycles(db, snoozes(db), [id], on)))
    throw new Error("session_park: this link would create or join an unverifiable chain or cycle");
  const peer = await ctx.session.get({ sessionID: on });
  if (!reachable(peer)) throw new Error("session_park: blocked needs an open peer without a staged undo");
  if (opened(file, (db) => halts(db, peer)))
    throw new StoppedBlocker(
      "Cullyn stopped the blocking session. He needs to reply there before it can take the request.",
    );
  return peer;
}

const positions = `
  WITH parts AS (
    SELECT m.seq, m.id AS messageID, p.data AS part
    FROM session_message m CROSS JOIN session_part p ON p.message_id=m.id
    WHERE m.session_id=?1 AND m.type='assistant' AND p.session_id=?1 AND p.type='tool' AND instr(p.data,'"mail"')
    UNION ALL
    SELECT m.seq, m.id, p.value FROM session_message m, json_each(m.data,'$.content') p
    WHERE m.session_id=?1 AND m.type='assistant' AND instr(m.data,'"mail"')
  )
  SELECT seq, messageID, part ->> '$.id' AS callID, part ->> '$.state.metadata.id' AS id,
    CASE WHEN part ->> '$.state.metadata.id'=?2 THEN part -> '$.state.metadata' END AS metadata,
    CASE WHEN part ->> '$.state.metadata.id'=?2 THEN part -> '$.state.input' END AS input
  FROM parts WHERE part ->> '$.executed' IS NOT 1 AND part ->> '$.type'='tool' AND part ->> '$.name'='mail'
    AND part ->> '$.state.status'='completed' AND part ->> '$.state.metadata.id' IN (SELECT value FROM json_each(?3))
  LIMIT ${historyLimit + 1}`;

const automation = `
  SELECT 1 FROM session_message WHERE session_id = ?1 AND type IN ('user','synthetic')
    AND (id GLOB 'msg_aut_*' OR json_type(data, '$.metadata.automation') IS NOT NULL OR data ->> '$.metadata.source' = 'automation')
    AND seq > coalesce((SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type = 'idle'), -1)
  LIMIT 1`;

async function competing(ctx: Plugin.Context, history: Ledger, by: string, newer: ReadonlySet<string>) {
  const asks = new Set(
    open(history)
      .filter(({ mail }) => mail.kind === "ask")
      .map(({ peer }) => peer),
  );
  const peers = [...new Set([...asks, ...newer])].filter((id) => id !== by && !history.unreachable.includes(id));
  const sessions = await Promise.all(peers.map((sessionID) => ctx.session.get({ sessionID })));
  return sessions.some((peer) => eligible(peer) && (asks.has(peer.id) || standsBy(active(peer))));
}

function delivered(db: Database, sessionID: string, id: string) {
  const [row, alias] = db
    .query<{ id: string; meta: string | null }, [string, string]>(
      `SELECT id, data -> '$.metadata' AS meta FROM session_message
       WHERE session_id = ?1 AND type = 'synthetic' AND (id = ?2 OR data ->> '$.metadata.id' = ?2)
       AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND (id = ?2 OR payload ->> '$.metadata.id' = ?2))
       LIMIT 2`,
    )
    .all(sessionID, id);
  return !alias && row?.id === id && row.meta ? read(JSON.parse(row.meta)) : undefined;
}

type Call = { seq: number; id: string; messageID: string; callID: string; metadata: string; input: string };
type Direct = { by: string; handoff: string };
const decode = Schema.decodeUnknownOption(LetterInput, { onExcessProperty: "error" });

function typed(call: Call) {
  const { urgent, ...input } = JSON.parse(call.input);
  return Option.getOrUndefined(decode(JSON.parse(call.metadata).level ? input : leveled({ ...input, urgent })));
}

function bound(row: Receipt, call: Call, hostID?: string) {
  return (
    row.route !== "request" &&
    row.status === "delivered" &&
    !!hostID &&
    hostID === row.hostID &&
    row.origin === origin({ sessionID: row.mail.from, messageID: call.messageID, id: call.callID }) &&
    matchesInput(row.mail, row.address, typed(call))
  );
}

function fresh(db: Database, target: Session, proof: Handoff) {
  const valid = db
    .query(`
    SELECT 1 FROM session_v2 WHERE id=?1 AND revert IS NULL AND time_archived IS NULL
      AND (json_type(metadata,'$.parkHandoff') IS NULL OR
        (metadata ->> '$.parkHandoff.seq' < ?2 AND metadata ->> '$.parkHandoff.sent' < ?3))
      AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND (seq>=?2 OR time_created>=?3)
        AND (type='user' OR (type='synthetic' AND (data ->> '$.metadata.source' IN
          ('workflow','publish','park','done','automation') OR
          json_type(data,'$.metadata.automation') IS NOT NULL OR
          (data ->> '$.metadata.source'='question' AND data ->> '$.metadata.state' IS NOT 'check') OR
          json_type(data,'$.metadata.completed')='true'))))
  `)
    .get(target.id, proof.seq, proof.sent);
  const last = target.metadata?.parkHandoff;
  if (!valid || (last !== undefined && (!Schema.is(Handoff)(last) || last.sent >= proof.sent || last.seq >= proof.seq)))
    throw new Error("session_park: this handoff is stale or already used");
}

function position(db: Database, sender: string, id: string, history: Ledger) {
  const ids = history.sent.map(({ mail }) => mail.id);
  const calls = bounded(db.query<Call, [string, string, string]>(positions).all(sender, id, JSON.stringify(ids)));
  const [call, duplicate] = calls.filter((entry) => entry.id === id);
  if (!call?.callID || duplicate) throw new Error("session_park: need one completed sender call for this handoff");
  return { call, order: new Map(calls.map((entry) => [entry.id, entry.seq])) };
}

function direct(db: Database, box: Receipts, target: Session, input: Direct) {
  const { by, handoff: id } = input;
  const history = box.view(db, target.id, id);
  const row = box.find(id, db);
  const outgoing = history.sent.find(
    ({ mail, parked }) => mail.id === id && mail.to === by && !mail.completed && !parked,
  );
  const received = row ? row.mail : delivered(db, by, id);
  const { call, order } = position(db, target.id, id, history);
  if (
    !outgoing ||
    received?.id !== id ||
    received.from !== target.id ||
    received.to !== by ||
    received.completed ||
    received.automation ||
    !sameEnvelope(JSON.parse(call.metadata), received) ||
    !sameEnvelope(outgoing.mail, received) ||
    (row && !bound(row, call, outgoing.hostMessageID))
  )
    throw new Error("session_park: use a direct handoff delivered to this session");
  const sent = received.sent;
  const seq = call.seq;
  fresh(db, target, { seq, sent });
  const others = new Set(
    history.sent
      .filter(({ mail }) => mail.sent >= sent || (order.get(mail.id) ?? seq) >= seq)
      .map(({ mail }) => mail.to),
  );
  return { history, others, seq, sent };
}

export async function accept(ctx: Plugin.Context, box: Receipts | undefined, target: Session, input: Direct) {
  if (!box) throw new Error("session_park: mail receipts unavailable");
  const file = box.host;
  const caller = await blocker(ctx, file, target.id, input.by);
  if (!standsBy(active(caller)) || opened(file, (db) => db.query(automation).get(input.by)))
    throw new Error("session_park: only the assigned Owner, PM or Maintainer accepting the handoff may link it");
  const inspect = () => box.atomic((db) => direct(db, box, target, input));
  const proof = inspect();
  if (await competing(ctx, proof.history, input.by, proof.others))
    throw new Error("session_park: another peer may own the next result. Resolve that with the peers before parking.");
  if (!isDeepStrictEqual(proof, inspect()) || opened(file, (db) => db.query(automation).get(input.by)))
    throw new Error("session_park: handoff changed while checking it");
  return { seq: proof.seq, sent: proof.sent };
}

export async function release(
  ctx: Plugin.Context,
  file: string,
  caller: Session,
  target: { id: string; wake: Extract<Wake, { kind: "blocked" }>; requested: boolean },
) {
  const { wake } = target;
  const { roots } = inventory(file);
  if (!roots.has(target.id) || !roots.has(caller.id) || !reachable(caller))
    throw new Error("session_park: release requires visible open roots");
  if (target.requested) return;
  if (wake.request && roots.has(wake.on) && reachable(await ctx.session.get({ sessionID: wake.on }))) {
    if (caller.id !== wake.on)
      throw new Error(
        "session_park: wait for the blocking peer's verified completion or retraction, Cullyn's explicit release, or an Owner or PM to end it",
      );
    return;
  }
  if (caller.id !== target.id && !standsBy(active(caller)))
    throw new Error("session_park: recovery requires the parked session or an assigned Owner, PM or Maintainer");
}

export async function register(
  ctx: Plugin.Context,
  file: string,
  id: string,
  { wake, at, check }: Pick<Park, "wake" | "at" | "check">,
): Promise<Wake> {
  if (wake.kind === "blocked") {
    if (!wake.condition) throw new Error("session_park: blocked needs a completion condition");
    await blocker(ctx, file, id, wake.on);
    const lasting = check !== undefined;
    const request = await send(ctx, file, id, {
      generation: { at, condition: wake.condition, ...(lasting && { lasting }) },
      to: wake.on,
      kind: "info",
      subject: notify.subject,
      body: [
        `${notify.lead}${JSON.stringify(wake.condition)}`,
        lasting
          ? "Keep this promise even if the sender's park ends, because it can park on the same result again without asking twice."
          : "Check the sender's current park before replying; ignore this request if it no longer matches.",
        `Within existing approvals only, verify this exact result. When met, send info mail back with replyTo set to this mail ID, completed: true, and evidence in body.${lasting ? " If that's refused because the park ended, send it without completed." : ""}`,
        "Do not acknowledge. Omit completed for progress, failure or uncertainty. Keep this promise and mail ID in standing notes until settled.",
      ].join("\n"),
    });
    return { ...wake, request: request.id };
  }
  if (wake.kind === "dependency") {
    if ((wake.human || check !== undefined) && wake.automation === undefined) return wake;
    const proof = lookup(file, id, wake);
    if (wake.human || proof?.status !== "active" || proof.runs || !proof.due || proof.due <= Date.now())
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

const value = (json: string | null): unknown => (json === null ? null : JSON.parse(json));

function result(row: Route) {
  const proof = value(row.proof);
  const failure = value(row.failure);
  if (proof !== null && failure !== null) return;
  const text = proof ?? failure;
  if (typeof text === "string" && text.trim()) return { text, failed: failure !== null };
}

function receipt(park: Park, row: Route) {
  if (park.wake.kind !== "dependency" || !park.wake.automation) return;
  if (row.status !== "done" || !row.ran || row.ran < park.at || !["fired", "late"].includes(row.outcome ?? "")) return;
  const message = `msg_${park.wake.automation}_${row.runs}_send`;
  const found = row.message === message && result(row);
  if (found) return { message, ...found };
}

export function problem(file: string, id: string, park: Park) {
  const { wake } = park;
  if (wake.kind !== "dependency" || !wake.automation) return;
  const row = lookup(file, id, wake);
  if (!row) return "missing or mismatched";
  if (row.status === "paused") return "paused";
  if (row.status === "active" && row.message) return "sent a prompt without `done: true`, so it can keep prompting";
  if (row.status === "active" && row.due && row.outcome === "failed" && row.failures === 1) return;
  if (failed(row)) return row.outcome;
  if (row.status === "active") return row.due ? undefined : "unscheduled";
  const found = receipt(park, row);
  if (!found) return "stopped without one verified proof or failure";
  const inFlight = opened(file, (db) =>
    db
      .query(`SELECT 1 FROM session_v2 s WHERE s.id = ?1 AND (
      EXISTS (SELECT 1 FROM session_inbox i WHERE i.session_id = s.id AND i.id = ?2
        AND NOT coalesce(s.idle_outcome IN ('failed', 'interrupted') AND s.time_idle >= i.time_created, 0))
      OR (s.time_suspended IS NOT NULL AND EXISTS (
        SELECT 1 FROM session_message m WHERE m.session_id = s.id AND m.id = ?2)))`)
      .get(id, found.message),
  );
  if (!inFlight) return `${found.failed ? "failure" : "proof"} recorded but handoff not received`;
}

function answered(file: string, id: string, park: Park, inputs: Input[]) {
  const box = current(file);
  if (!box) return;
  const reply = inputs.find((input) => {
    const mail = input.completion && read(JSON.parse(input.completion));
    return mail && mail.id === input.id && mail.to === id && proven(box, park, mail);
  });
  return reply && { source: `completion mail ${reply.id}` };
}

type Verified = { source: string; failed?: boolean };

export function verified(
  file: string,
  id: string,
  park: Park,
  inputs: Input[],
): Verified | typeof settling | undefined {
  const { wake } = park;
  if (wake.kind === "blocked") return answered(file, id, park, inputs);
  if (wake.kind === "dependency") return checked(file, id, park, inputs);
  if (wake.kind === "time" || wake.kind === "soak")
    return Date.now() >= wake.at && inputs.some((input) => input.timer === wake.timer)
      ? { source: "time reached" }
      : undefined;
}

function checked(file: string, id: string, park: Park, inputs: Input[]): Verified | typeof settling | undefined {
  const { wake } = park;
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
  const found = receipt(park, row);
  if (!found || !deliveries.some((input) => input.id === found.message)) return;
  const report = JSON.stringify(found.text.slice(0, 500));
  return {
    source: `check ${found.message} reporting ${found.failed ? `failure ${report}` : report}`,
    failed: found.failed,
  };
}

export function returned(park: Park, { source, failed }: Verified) {
  const repeat =
    park.check !== undefined && park.wake.kind === "blocked"
      ? ` If you still need that result from ${park.wake.on}, park with the same \`condition\`, word for word, so an unanswered request isn't sent twice.`
      : "";
  const recovery =
    park.check !== undefined
      ? " Read your standing notes too. This needs no **Park release** review."
      : park.wake.kind !== "wait" && park.checkpoint
        ? ` Load \`recommended\` and follow Park release once for ${park.checkpoint} (parked at ${park.at}), even if the checkpoint is missing.`
        : "";
  const unmet = failed
    ? " The check failed, so don't treat its condition as met or this as a success. Tell Cullyn once what failed."
    : "";
  return `Park cleared by ${source}: ${handoff(park)}.${unmet} Check new input, evidence and standing holds first.${recovery}${repeat} This grants no approval and lifts no release freeze. ${
    park.resume
      ? "Resume only the approved next step if still applicable."
      : "Bring next back to Cullyn; do not start it without approval. Workflow steps stay held until his input or until he starts a workflow."
  }`;
}
