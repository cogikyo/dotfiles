import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { RootID } from "../../focus/rpc.ts";
import { opened } from "../../mail/store.ts";
import { publishPending } from "../../publish/pending.ts";
import { settled, Ship } from "../../publish/set.ts";
import { parse } from "../../workflow/parse.ts";
import { bytes } from "../../workflow/rpc.ts";
import { readFlow, ready } from "../../workflow/state.ts";
import { halts, holds } from "../hold.ts";
import { screen } from "../inventory.ts";
import { parked } from "../park.ts";
import { ancestors, below } from "../query.ts";
import { recover } from "../roles.ts";
import { namespace } from "./key.ts";
import { active, hash, latest, mode, read, type Group, type Ledger } from "./ledger.ts";
import type { Control, Group as View, Root, Roster } from "./terms.ts";

const prefix = namespace("publish");
const workflow = namespace("workflow");
const goal = namespace("opencode.goal");
const isID = Schema.is(RootID);
const facts = `
  SELECT s.id, s.directory, s.title, s.workspace_id AS workspaceID, s.fork_session_id AS fork, s.time_created AS created,
    s.metadata, s.revert IS NOT NULL AS undo, s.idle_outcome AS outcome, s.time_idle AS idle,
    s.time_busy > coalesce(s.time_idle, -1) AS busy, s.time_suspended AS suspended, s.time_compacting AS compacting,
    (SELECT value FROM kv WHERE key='${workflow}flow/'||s.id) AS flow,
    (SELECT value ->> '$.state' FROM kv WHERE key='${workflow}review/'||s.id) AS review,
    (SELECT value FROM kv WHERE key='${prefix}offer2/'||s.id) AS offer,
    (SELECT value FROM kv WHERE key='${prefix}set/'||s.id) AS ship,
    (SELECT value FROM kv WHERE key='${goal}session:'||s.id) AS goal,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id=s.id AND type IN ('user','synthetic')
      AND payload ->> '$.metadata.source'='goal') OR
    EXISTS (SELECT 1 FROM session_message WHERE session_id=s.id AND type IN ('user','synthetic')
      AND seq > coalesce((SELECT max(seq) FROM session_message WHERE session_id=s.id AND type='idle'),-1)
      AND data ->> '$.metadata.source'='goal') AS kickoff
  FROM session_v2 s WHERE s.id IN (SELECT value FROM json_each(?))`;

type Row = {
  id: string;
  directory: string;
  workspaceID: string | null;
  title: string | null;
  fork: string | null;
  created: number;
  metadata: string | null;
  undo: number;
  busy: number | null;
  idle: number | null;
  outcome: string | null;
  suspended: number | null;
  compacting: number | null;
  flow: string | null;
  review: string | null;
  offer: string | null;
  ship: string | null;
  goal: string | null;
  kickoff: number;
};

function exclusion(row: Row): Root["out"] {
  if (row.undo) return "undo";
  if (row.kickoff || (row.goal && JSON.parse(row.goal).status === "active")) return "goal";
  if (publishPending(row.id)) return "publish";
  if (row.offer) {
    const { until } = JSON.parse(row.offer);
    if (!Number.isSafeInteger(until) || until > Date.now()) return "publish";
  }
  if (row.ship) {
    const ship = JSON.parse(row.ship);
    if (!Schema.is(Ship)(ship) || ship.root !== row.id || !settled(ship)) return "publish";
  }
}

function work(row: Row, held: boolean) {
  if (held || !row.flow || row.review === "starting") return false;
  const flow = readFlow(JSON.parse(row.flow));
  const { steps, errors } = parse(flow.source);
  if (!flow.approval || errors.length) return false;
  const open = ready(flow, steps);
  return steps.some(({ owner, n }) => owner.kind !== "you" && open.includes(n));
}

function inspect(db: Database, row: Row, ledger: Ledger) {
  const { id, title, directory, workspaceID, fork, created } = row;
  const metadata: Record<string, unknown> = JSON.parse(row.metadata ?? "{}");
  if (metadata.automation || !isID(id)) return;
  const role = recover({ id, metadata });
  const binding = hash([
    id,
    created,
    directory,
    workspaceID,
    fork,
    role?.role,
    role?.role === "contributor" && role.term,
  ]);
  const out = exclusion(row);
  const stopped = !!halts(db, { id, metadata });
  const aside = metadata.park !== undefined && parked(metadata)?.check === undefined;
  const held = stopped || aside || holds(db, { id, metadata });
  const generation = active(ledger, id)?.id ?? latest(ledger, id)?.id;
  const rev = hash([binding, title, role, metadata.origin, generation, out]);
  const planned = work(row, held);
  return {
    ...row,
    metadata,
    role: role?.role,
    binding,
    out,
    held,
    stopped,
    rev,
    planned,
    ready: !!row.busy || planned,
  };
}

export type Fact = NonNullable<ReturnType<typeof inspect>>;
export type Facts = Map<string, Fact>;

export function roster(db: Database, ledger: Ledger, ids?: Iterable<string>) {
  const { roots } = screen(db, ids);
  const lineage = ancestors(db, [...roots.keys()]);
  const known = new Set(lineage.map(({ id }) => id));
  const missing = below(
    lineage,
    lineage.flatMap(({ parent, fork }) => [parent, fork].filter((id): id is string => !!id && !known.has(id))),
  );
  const rows = db.query<Row, [string]>(facts).all(JSON.stringify([...roots.keys()]));
  const result: Facts = new Map();
  for (const row of rows) {
    const fact = inspect(db, row, ledger);
    if (fact && !missing.has(row.id)) result.set(row.id, fact);
  }
  return result;
}

export const revision = (fact: Fact, control: Control) => hash([fact.rev, control.generation]);
export const checksum = (group: Group, control: Control, facts: Facts, partial = false) => {
  const ids = [group.owner, ...group.members.map(({ id }) => id)];
  if (group.wake.kind === "blocked") ids.push(group.wake.blocked_on);
  return hash([control.generation, group.id, group.phase, partial, ids.map((id) => [id, facts.get(id)?.rev])]);
};

export function visible(group: Group, facts: Facts, control: Control, listed?: ReadonlySet<string>): View | undefined {
  const { id, owner, why, wake, phase, since } = group;
  const shown = (root: string) => facts.has(root) && (!listed || listed.has(root));
  const members = group.members.map((member) => member.id).filter(shown);
  if (!members.length || (phase === "proposed" && facts.get(owner)?.role !== "owner")) return;
  if (
    !shown(owner) ||
    members.length !== group.members.length ||
    (wake.kind === "blocked" && !shown(wake.blocked_on))
  ) {
    if (phase === "proposed") return;
    return { id, revision: checksum(group, control, facts, true), phase, members, partial: true };
  }
  const full = { id, revision: checksum(group, control, facts), members, owner_id: owner, why, wake };
  return phase === "proposed" ? { ...full, phase } : { ...full, phase, since: new Date(since).toISOString() };
}

export function snapshot<T>(file: string, run: (db: Database) => T) {
  return opened(file, (db) => db.transaction(() => run(db))());
}

export function project(
  ledger: Ledger,
  facts: Facts,
  control: Control,
  ids: readonly string[],
  at = Date.now(),
): Roster {
  const listed = new Set(ids);
  const groups = ledger.groups.flatMap((group) => visible(group, facts, control, listed) ?? []);
  const recovery = new Map<string, "peer" | "wake">();
  const recover = (members: readonly { id: string }[], why: "peer" | "wake") => {
    const member = members.find(({ id }) => listed.has(id) && facts.has(id));
    if (member) recovery.set(member.id, why);
  };
  for (const group of ledger.groups) {
    if (!group.repair) continue;
    const view = groups.find(({ id }) => group.id === id);
    recover(group.members, view && !("partial" in view) ? "peer" : "wake");
  }
  for (const end of ledger.returns)
    if (end.wake)
      recover(
        end.members.filter((member) => !member.superseded),
        "wake",
      );
  const roots: Root[] = [];
  for (const id of ids) {
    const fact = facts.get(id);
    if (!fact) continue;
    const { out, ready } = fact;
    const repair = recovery.get(id);
    roots.push({
      id,
      ...(out ? { out } : { rev: revision(fact, control) }),
      ...(ready && { ready }),
      ...(repair && { recovery: repair }),
    });
  }
  const reply = { mode: control.mode, at, roots, groups };
  if (roots.length > 1000 || bytes({ output: reply }) > 256 * 1024) throw new Error("Project Snooze roster too large.");
  return reply;
}

export function list(file: string, ids?: readonly string[]) {
  const control = mode();
  const at = Date.now();
  return snapshot(file, (db) => {
    const ledger = read(db);
    const all =
      ids &&
      new Set([
        ...ids,
        ...ledger.groups.flatMap((group) => [
          group.owner,
          ...group.members.map(({ id }) => id),
          ...(group.wake.kind === "blocked" ? [group.wake.blocked_on] : []),
        ]),
      ]);
    const facts = roster(db, ledger, all);
    const current = mode();
    if (current.generation !== control.generation || current.mode !== control.mode)
      throw new Error("Project Snooze controls changed.");
    return project(ledger, facts, control, ids ?? [...facts.keys()], at);
  });
}

export function attention(file: string) {
  const idle = { wake: false, idle: true } as const;
  try {
    mode();
  } catch {
    return idle;
  }
  return snapshot(file, (db) => {
    const ledger = read(db);
    const pending = [...ledger.groups.filter((group) => group.repair), ...ledger.returns.filter((end) => end.wake)];
    if (!pending.length) return ledger.groups.length ? { wake: false } : idle;
    const facts = roster(
      db,
      ledger,
      pending.flatMap(({ members }) => members.map(({ id }) => id)),
    );
    const wake = pending.some(({ members }) =>
      members.every((member) => ("superseded" in member && member.superseded) || !facts.has(member.id)),
    );
    return { wake };
  });
}

export function idleGroups(file: string) {
  return snapshot(file, (db) => {
    const ledger = read(db);
    const groups = ledger.groups.filter((group) => group.phase === "active");
    const held = new Map<string, { id: string; wake?: Group["wake"] }>();
    if (!groups.length) return held;
    const roots = roster(db, ledger);
    for (const group of groups) {
      const ids = group.members.map(({ id }) => id);
      const full =
        roots.has(group.owner) &&
        ids.every((id) => roots.has(id)) &&
        (group.wake.kind !== "blocked" || roots.has(group.wake.blocked_on));
      for (const id of ids) if (roots.has(id)) held.set(id, { id: group.id, ...(full && { wake: group.wake }) });
    }
    return held;
  });
}

export function cycles(db: Database, ledger: Ledger, from: string[], peer: string) {
  const { roots, hidden } = screen(db);
  const path = new Set(from);
  const done = new Set<string>();
  const reaches = (id: string): boolean => {
    if (path.has(id) || hidden.has(id)) return true;
    if (done.has(id)) return false;
    path.add(id);
    const on = roots.get(id)?.on;
    const wake = active(ledger, id)?.wake;
    if ((on && reaches(on)) || (wake?.kind === "blocked" && reaches(wake.blocked_on))) return true;
    path.delete(id);
    done.add(id);
    return false;
  };
  return reaches(peer);
}
