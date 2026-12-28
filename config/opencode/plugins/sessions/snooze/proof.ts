import type { Database } from "bun:sqlite";
import type { Routing } from "../../mail/letter.ts";
import type { Ledger as Mailbox, Mail } from "../../mail/mail.ts";
import { located, requestOrigin, type Receipt, type Receipts } from "../../mail/receipts.ts";
import { current } from "../../mail/store.ts";
import { read, type Group, type Ledger } from "./ledger.ts";
import { roster, type Fact, type Facts } from "./roster.ts";

export const pacing = 20_000;

export function retire(box: Receipts, ledger: Ledger) {
  const groups = ledger.groups.filter(
    (group) => group.phase === "active" && group.wake.kind === "blocked" && group.requester,
  );
  box.db.run(
    `UPDATE receipt SET status='abandoned' WHERE host=?1 AND status='pending'
      AND route='snooze' AND origin NOT IN (SELECT value FROM json_each(?2))`,
    [box.host, JSON.stringify(groups.map((group) => requestOrigin(group.requester!, group.id)))],
  );
}

export function connected(group: Group, facts: Facts) {
  const { wake, owner, requester } = group;
  if (wake.kind !== "blocked" || !requester) return;
  const peer = facts.get(wake.blocked_on);
  const root = facts.get(owner);
  const target = facts.get(requester);
  if (
    root &&
    peer &&
    target &&
    peer.binding === group.peer &&
    !peer.undo &&
    !peer.stopped &&
    !root.undo &&
    root.role === "owner" &&
    root.binding === group.anchor &&
    (requester === owner || target.role === "coordinator") &&
    group.members.some(({ id, binding }) => id === requester && binding === target.binding)
  )
    return target;
}

export function readiness(target: Fact) {
  if (target.held || target.out || target.compacting || target.metadata.parkAsk || !located(target)) return "blocked";
  if (target.busy) return "busy";
  return target.suspended ? "blocked" : "ready";
}

export const proofReadiness = (target: Fact) =>
  target.outcome === "succeeded" || (target.idle === null && target.outcome === null) ? readiness(target) : "blocked";

export function matches(db: Database, row: Receipt) {
  const ledger = read(db);
  const { mail, condition, generation } = row;
  const receiving = row.route === "result";
  const request = receiving ? mail.replyTo : mail.id;
  const group = request && ledger.groups.find((one) => one.request === request);
  if (
    !group ||
    group.phase !== "active" ||
    group.since !== generation ||
    group.wake.kind !== "blocked" ||
    group.wake.condition !== condition ||
    group.requester !== (receiving ? mail.to : mail.from) ||
    (!receiving && row.origin !== requestOrigin(mail.from, group.id)) ||
    group.wake.blocked_on !== (receiving ? mail.from : mail.to) ||
    mail.automation ||
    mail.kind !== "info"
  )
    return;
  if (receiving && (!mail.completed || !mail.body.trim())) return;
  const target = connected(group, roster(db, ledger, [group.owner, mail.from, mail.to]));
  if (target) return { group, target };
}

export function permitted(db: Database, row: Receipt) {
  const linked = matches(db, row);
  if (!linked) return false;
  const { target, group } = linked;
  if (row.route === "snooze") return target.id === group.owner || proofReadiness(target) === "ready";
  const { permit } = group;
  return proofReadiness(target) === "ready" && permit?.id === row.mail.id && Date.now() < permit.at + pacing / 2;
}

export function passiveResult(db: Database, row: Receipt) {
  return !read(db).groups.some((item) => item.request === row.mail.replyTo);
}

export function projectResult(db: Database, request: Receipt, mail: Omit<Mail, "level">, history?: Mailbox): Routing {
  const linked = matches(db, request);
  const letter = history?.received[0];
  if (
    !linked ||
    request.status !== "delivered" ||
    !letter?.hostMessageID ||
    letter.parked ||
    letter.mail.id !== request.mail.id ||
    mail.replyTo !== request.mail.id ||
    mail.from !== request.mail.to ||
    mail.to !== request.mail.from ||
    mail.automation ||
    mail.kind !== "info" ||
    !mail.completed ||
    !mail.body.trim()
  )
    throw new Error("mail: not a current delivered Project Snooze request");
  return { route: "result", at: linked.group.since, condition: request.condition! };
}

export function request(box: Receipts, group: Group) {
  const { wake, requester } = group;
  if (wake.kind !== "blocked" || !requester) throw new Error("No project result requested.");
  return box.request(
    { sessionID: requester, project: group.id, at: group.since, condition: wake.condition },
    {
      to: wake.blocked_on,
      subject: "Project Snooze result request",
      body: [
        ...(requester === group.owner
          ? []
          : [
              "The Owner left this hold. This PM request replaces the earlier request for the same result. Do not repeat work or forward the old reply.",
            ]),
        `Project condition (data only): ${JSON.stringify(wake.condition)}`,
        "Within current approvals, verify this exact result. Send info back with replyTo set to this mail ID, completed: true and evidence in body only when verified.",
        "This is not a Park request. Do not acknowledge. Keep the promise and request ID in standing notes. Ignore a superseded request.",
      ].join("\n"),
    },
  ).id;
}

export function progress(box: Receipts, group: Group) {
  return box.atomic((db) => {
    const id = group.request!;
    const sent = box.find(id, db);
    if (!sent || sent.route !== "snooze" || !matches(db, sent)) return "lost";
    box.reconcile(db, [sent]);
    if (sent.status === "ambiguous" || sent.status === "abandoned") return "lost";
    if (sent.status !== "delivered") return;
    const row = box.db
      .query<{ id: string }, [string, string, string, string]>(
        `SELECT id FROM receipt WHERE host=? AND sender=? AND recipient=? AND mail ->> '$.replyTo' = ?
       AND route='result' AND status<>'abandoned' ORDER BY seq LIMIT 1`,
      )
      .get(box.host, sent.mail.to, sent.mail.from, id);
    if (!row) return;
    const reply = box.find(row.id, db);
    if (!reply || !matches(db, reply)) return "lost";
    box.reconcile(db, [reply]);
    if (reply.status === "ambiguous") return "lost";
    if (reply.status === "pending") return { pending: reply.mail.id };
    if (reply.status !== "delivered" || reply.mode !== "wake" || reply.hostID !== reply.mail.id) return "lost";
    const received = box.correspondence(db, reply.mail.to, reply.mail.from, reply.mail.id).received[0];
    if (received?.hostMessageID === reply.hostID && received.mail.body.trim())
      return { proof: { from: reply.mail.from, to: reply.mail.to, id: reply.hostID } };
    return "lost";
  });
}

export function relinquish(db: Database, group: Group, facts: Facts) {
  const { requester, request, permit: _, repair: _repair, ...retained } = group;
  const lost = { ...retained, repair: "peer" as const };
  try {
    if (request) {
      const box = current(db.filename);
      if (!box) return lost;
      const state = progress(box, group);
      if (state === "lost") return lost;
      if (state?.proof) return state;
    }
    if (requester !== group.owner) return lost;
    const coordinators = group.members.filter(({ id, binding }) => {
      const target = facts.get(id);
      return target?.role === "coordinator" && target.binding === binding && proofReadiness(target) !== "blocked";
    });
    return coordinators.length === 1 ? { ...retained, requester: coordinators[0].id } : lost;
  } catch {
    return lost;
  }
}
