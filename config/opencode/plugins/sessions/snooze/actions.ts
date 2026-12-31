import type { Database } from "bun:sqlite";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { discussions } from "../../focus/discussion.ts";
import { located } from "../../mail/receipts.ts";
import { tryReserveAdmission } from "../../publish/pending.ts";
import { serial } from "../../workflow/review.ts";
import { humanInput } from "../hold.ts";
import { namespace } from "./key.ts";
import {
  contains,
  delivered,
  fresh,
  hash,
  latest,
  load,
  mode,
  type Group,
  type Ledger,
  type Member,
  type Return,
  type Write,
} from "./ledger.ts";
import { relinquish } from "./proof.ts";
import { exclusion, instructions, type Request } from "./release.ts";
import { checksum, cycles, project, revision, roster, snapshot, visible, type Fact, type Facts } from "./roster.ts";
import {
  Batch,
  Command,
  type Action,
  type Control,
  type Outcome,
  type Proposal,
  type Report,
  type Wake,
} from "./terms.ts";

type Start = Extract<Action, { action: "start" }>;
type Checked = { db: Database; ledger: Ledger; facts: Facts; control: Control };
type Result = Ledger | "refused" | "stale";
const ids = (group?: Group) => group?.members.map(({ id }) => id) ?? [];
const forget = (ledger: Ledger, group?: Group) => ledger.groups.filter((one) => one !== group);
const decode = Schema.decodeUnknownOption(Command, { onExcessProperty: "error" });
const batch = Schema.decodeUnknownOption(Batch, { onExcessProperty: "error" });
const workflow = namespace("workflow");
const approvals = `
  SELECT (SELECT value ->> '$.approval' FROM kv WHERE key='${workflow}flow/'||?1) AS approval,
    (SELECT value ->> '$.form' FROM kv WHERE key='${workflow}ship/'||?1
      AND json_type(value,'$.chosen')='array') AS chosen`;

export function exit(
  db: Database,
  ledger: Ledger,
  facts: Facts,
  group: Group,
  { reason, only, proof, keep }: Pick<Return, "reason" | "proof"> & { only?: string; keep?: Set<string> },
): Ledger {
  const released = group.members.filter(({ id }) => (!only || id === only) && !keep?.has(id));
  const others = group.members.filter((member) => !released.includes(member));
  const groups = forget(ledger, group);
  const remaining = only && only === group.requester ? relinquish(db, group, facts) : group;
  if ("proof" in remaining) return exit(db, ledger, facts, group, { reason: "result", proof: remaining.proof });
  if (others.length && !keep) groups.push({ ...remaining, members: others });
  if (!released.length) return { ...ledger, groups };
  const retire = db.query<{ approval: string | null; chosen: string | null }, [string]>(approvals);
  const inbox = db.query<{ id: string }, [string]>(
    `SELECT id FROM session_inbox WHERE session_id=? AND ${humanInput("payload", "lab")}`,
  );
  const members = released.map((member) => {
    const { approval, chosen } = retire.get(member.id)!;
    const queued = inbox.all(member.id).map(({ id }) => id);
    return {
      ...member,
      ...(approval && { approval }),
      ...(chosen && chosen !== approval && { chosen }),
      ...(queued.length && { queued }),
    };
  });
  const owed = !only || members.some(({ owed, id }) => owed || facts.get(id)?.planned);
  const end: Return = {
    id: fresh(),
    group: group.id,
    owner: group.owner,
    since: group.since,
    at: Date.now(),
    members,
    reason,
    ...(proof && { proof }),
    ...(owed && reason !== "replacement" && !proof && { wake: { individual: !!only } }),
  };
  return { ...ledger, groups, returns: [...ledger.returns, end] };
}

function accepts({ db, ledger, facts, control }: Checked, members: string[], wake: Wake) {
  if (wake.kind === "time") return Date.parse(wake.until) > Date.now();
  if (wake.kind !== "blocked") return true;
  const peer = facts.get(wake.blocked_on);
  return (
    peer &&
    !peer.out &&
    !peer.stopped &&
    located(peer) &&
    revision(peer, control) === wake.peer_rev &&
    !cycles(db, ledger, members, peer.id)
  );
}

export const coordinates = (end: Return, fact: Fact) =>
  (fact.id === end.owner && fact.role === "owner") || fact.role === "coordinator";

function covered(end: Return, members: Return["members"], facts: Facts) {
  let coordinator = false;
  for (const member of members) {
    const fact = facts.get(member.id);
    if (!fact || fact.binding !== member.binding) return false;
    if (member.superseded) coordinator ||= coordinates(end, fact);
    else if (coordinates(end, fact) || member.owed || fact.planned) return false;
  }
  return coordinator;
}

function start(
  checked: Checked,
  owner: string,
  choice: Omit<Start, "action" | "replace">,
  options: { previous?: Group; propose?: boolean },
): Result {
  const { facts, control } = checked;
  const { previous, propose } = options;
  const { why, wake } = choice;
  if (control.mode !== "full" || !choice.members.some(({ id }) => id === owner)) return "refused";
  if (facts.get(owner)?.role !== "owner") return "stale";
  const selected = new Set(choice.members.map(({ id }) => id));
  const ledger = {
    ...checked.ledger,
    groups: checked.ledger.groups.filter(
      (group) =>
        group.phase === "active" ||
        group === previous ||
        (group.owner !== owner && !group.members.some(({ id }) => selected.has(id))) ||
        !!visible(group, facts, control),
    ),
  };
  if (
    forget(ledger, previous).some((group) => group.owner === owner || group.members.some(({ id }) => selected.has(id)))
  )
    return "stale";
  const members = [];
  for (const { id, rev } of choice.members) {
    const fact = facts.get(id);
    if (!fact || fact.out || revision(fact, control) !== rev) return "stale";
    const before = previous?.members.find((member) => member.id === id);
    if (previous?.phase === "proposed" && before?.rev !== rev) return "stale";
    const end = !propose && latest(ledger, id);
    const handoff =
      end && end.wake && end.members.find((member) => member.id === id && member.binding === fact.binding);
    const owed = before?.owed || (handoff && handoff.owed);
    members.push({
      id,
      rev,
      binding: fact.binding,
      ...(before && previous?.phase === "active" && { joined: before.joined ?? previous.since }),
      ...(owed && { owed }),
    });
  }
  if (!accepts(checked, [...selected], wake)) return "stale";
  const next =
    previous?.phase === "active"
      ? exit(checked.db, ledger, facts, previous, { reason: "replacement", keep: selected })
      : { ...ledger, groups: forget(ledger, previous) };
  const group: Group = {
    id: fresh(),
    owner,
    members,
    why,
    wake,
    since: Date.now(),
    phase: propose ? "proposed" : "active",
    ...(wake.kind === "blocked" && {
      peer: facts.get(wake.blocked_on)!.binding,
      anchor: facts.get(owner)!.binding,
      requester: owner,
    }),
  };
  const replaces = ({ id, binding }: Member) => selected.has(id) && facts.get(id)?.binding === binding;
  const returns = propose
    ? next.returns
    : next.returns.map((end): Return => {
        if (!end.wake || !end.members.some(replaces)) return end;
        const { wake, ...prior } = end;
        const left = end.members.map((member) =>
          replaces(member) ? { ...member, superseded: true as const } : member,
        );
        if (
          left.every((member) => member.superseded) ||
          (!wake.individual && covered(end, left, facts)) ||
          delivered(checked.db, end)
        )
          return prior;
        const claim =
          wake.to && left.some((member) => member.id === wake.to && member.superseded)
            ? { individual: wake.individual }
            : wake;
        return { ...prior, members: left, wake: claim };
      });
  return { ...next, returns, groups: [...next.groups, group] };
}

function decide(checked: Checked, { sessionID, snooze }: Pick<Command, "sessionID" | "snooze">): Result {
  const { ledger, facts, control } = checked;
  if (!facts.has(sessionID)) return "stale";
  const ref = snooze.action === "start" ? snooze.replace : snooze;
  const previous = ledger.groups.find((group) => group.id === ref?.id);
  const view = previous && visible(previous, facts, control);
  if (ref && (!previous || !view || view.revision !== ref.revision)) {
    if (
      snooze.action !== "release" ||
      snooze.scope !== "member" ||
      !previous ||
      checksum(previous, control, facts, true) !== ref.revision
    )
      return "stale";
  }
  switch (snooze.action) {
    case "start":
      if (
        previous &&
        (previous.owner !== sessionID ||
          previous.phase !== "active" ||
          !view ||
          "partial" in view ||
          previous.members.some(({ id }) => facts.get(id)?.out))
      )
        return "stale";
      return start(checked, sessionID, snooze, { previous });
    case "confirm":
    case "dismiss":
      if (!previous || previous.owner !== sessionID || previous.phase !== "proposed") return "stale";
      if (snooze.action === "dismiss") return { ...ledger, groups: forget(ledger, previous) };
      return start(checked, sessionID, { ...previous, members: snooze.members }, { previous });
    case "release":
      if (!previous || previous.phase !== "active" || !contains(previous, sessionID)) return "stale";
      if (snooze.scope === "group" && (!view || "partial" in view)) return "refused";
      return exit(checked.db, ledger, facts, previous, {
        reason: "release",
        only: snooze.scope === "member" ? sessionID : undefined,
      });
  }
}

export function locked<T>(roots: string[], run: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(roots)].sort();
  const next = (index: number): Promise<T> =>
    index === ordered.length ? run() : serial(ordered[index], () => next(index + 1));
  return next(0);
}

type Done = Extract<Report, { outcome: "done" }>;

function releaseAll(checked: Checked, input: Batch, { id, at, matches }: Request) {
  const { control, facts, ledger } = checked;
  const selected = new Map(input.groups.map((row) => [row.id, row.revision]));
  const digest = hash([...selected].toSorted(([a], [b]) => a.localeCompare(b)));
  const prior = ledger.receipts.find((receipt) => receipt.id === id);
  if (prior) return prior.digest === digest && prior.outcome === "done" ? "replay" : "refused";
  const groups: Done["groups"][number][] = [];
  const skipped: Done["skipped"][number][] = [];
  let next = ledger;
  for (const group of ledger.groups) {
    const view = visible(group, facts, control);
    if (!view) continue;
    const { id: groupID, members } = view;
    const reason = exclusion(view, matches);
    if (reason) {
      skipped.push({ id: groupID, reason });
      continue;
    }
    if (group.since <= 0 || group.since > at || selected.get(groupID) !== view.revision) return "stale";
    selected.delete(groupID);
    const result = decide(
      { ...checked, ledger: next },
      {
        sessionID: members[0],
        snooze: { action: "release", scope: "group", id: groupID, revision: view.revision },
      },
    );
    if (typeof result === "string") return result;
    next = result;
    groups.push({
      id: groupID,
      revision: view.revision,
      owner_id: group.owner,
      members,
      released: true,
      wake: "pending",
    });
  }
  if (selected.size) return "stale";
  const receipt = { id, digest, outcome: "done" as const };
  return {
    next: { ...next, receipts: [...next.receipts, receipt] },
    output: { outcome: "done" as const, groups, skipped },
  };
}

export function releases(file: string, write: Write) {
  const { prompt, request } = instructions();
  const release = async (raw: Batch, call: ToolContext): Promise<Report> => {
    const input = Option.getOrUndefined(batch(raw));
    if (!input) return { outcome: "refused" };
    return write(async (ledger, save) => {
      const selected = new Set(input.groups.map(({ id }) => id));
      const roots = ledger.groups.filter(({ id }) => selected.has(id)).flatMap(ids);
      return locked(roots, async () => {
        const result = snapshot(file, (db) => {
          const control = mode();
          const facts = roster(db, ledger);
          const command = request(db, call, control, facts.get(call.sessionID));
          if (!command) return "refused";
          const decision = releaseAll({ db, ledger, facts, control }, input, command);
          return isDeepStrictEqual(control, mode()) ? decision : "stale";
        });
        if (typeof result === "string") return { outcome: result };
        await save(result.next);
        return result.output;
      });
    });
  };
  return { prompt, release };
}

export function commands(file: string, write: Write) {
  const receipt = (commandID: string) => load(file).receipts.find((row) => row.id === commandID)?.outcome ?? "unknown";
  const apply = (ledger: Ledger, input: Command) =>
    snapshot(file, (db) => {
      const control = mode();
      const facts = roster(db, ledger);
      const result = decide({ db, ledger, control, facts }, input);
      if (typeof result !== "string" && "members" in input.snooze) project(result, facts, control, [...facts.keys()]);
      return result;
    });
  const pick = async (raw: Command): Promise<Outcome> => {
    const parsed = decode(raw);
    if (parsed._tag === "None") return "refused";
    const input = parsed.value;
    const { commandID: id, snooze } = input;
    const digest = hash(input);
    return write(async (ledger, save) => {
      const prior = ledger.receipts.find((row) => row.id === id);
      if (prior) return prior.digest === digest ? prior.outcome : "refused";
      const ref = snooze.action === "start" ? snooze.replace : snooze;
      const before = ledger.groups.find((group) => group.id === ref?.id);
      const selected = "members" in snooze ? snooze.members.map((member) => member.id) : [];
      const roots = [...new Set([...selected, ...ids(before)])].sort();
      return locked(roots, async () => {
        const release = [];
        try {
          if (selected.length) {
            for (const root of roots) {
              const free = tryReserveAdmission(root);
              if (!free) break;
              release.push(free);
            }
          }
          const result = selected.length && release.length !== roots.length ? "stale" : apply(ledger, input);
          const outcome = typeof result === "string" ? result : "done";
          const next = typeof result === "string" ? ledger : result;
          await save(
            { ...next, receipts: [...next.receipts, { id, digest, outcome }] },
            result === next ? selected : [],
          );
          if (result === next) for (const root of selected) discussions.delete(root);
          return outcome;
        } finally {
          for (const free of release) free();
        }
      });
    });
  };
  const propose = (owner: string, proposal: Proposal) =>
    write(async (ledger, save) => {
      const next = snapshot(file, (db) => {
        const control = mode();
        const facts = roster(db, ledger);
        const checked = { db, ledger, control, facts };
        const rev = (id: string) => (facts.has(id) ? revision(facts.get(id)!, control) : "");
        const members = proposal.members.map((id) => ({ id, rev: rev(id) }));
        const { why, wake } = proposal;
        const terms = wake.kind === "blocked" ? { ...wake, peer_rev: rev(wake.blocked_on) } : wake;
        const result = start(checked, owner, { members, why, wake: terms }, { propose: true });
        if (typeof result === "string")
          throw new Error("Cannot propose that exact set. Check the Owner, members and wake.");
        project(result, facts, control, [...facts.keys()]);
        return result;
      });
      await save(next);
    });
  return { pick, receipt, propose };
}
