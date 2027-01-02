import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import path from "node:path";
import { located, within } from "../guard/paths.ts";
import { opened } from "../mail/store.ts";
import { halted, halts, holds } from "../sessions/hold.ts";
import { activity, below, content, flagged, type Link } from "../sessions/query.ts";
import { maintainer, recover } from "../sessions/roles.ts";
import { tag } from "../sessions/tags.ts";
import { prepare, privateDir, vault } from "./archive.ts";
import { branchLog, check, digest, exists, hash, headLog, type identity, ref, type Target } from "./git.ts";
import type { Legacy } from "./legacy.ts";
import { edited, type Snapshot } from "./snapshot.ts";
import type { Input, Job } from "./tool.ts";

export type Release = {
  snapshot: string;
  message: string;
  line: string;
  decision?: string;
  reason?: string;
  to?: string;
  branch?: string;
};

export type Copy = {
  id: string;
  target: Target;
  base: string;
  main: string;
  generation: string;
  looseID?: string;
  attached?: true;
  initial?: { log: string; count: number; history: string };
  creator: string;
  owner: string;
  at: number;
  keep: ("branch" | "checkout")[];
  transfers: { by: string; to: string; at: number; accepted?: number; cancelled?: number; version: string }[];
  release?: Release;
  receipt?: string;
  retired?: number;
  legacy?: Legacy;
  pilot?: true;
};

export const fingerprint = ({ tip, generation, history, registration, extra, copy }: Snapshot) =>
  digest([tip, generation, history, registration, extra, copy && [copy.stage, copy.undo, copy.disk, copy.generated]]);
export const version = ({ release: _, receipt: __, ...copy }: Copy, snap: Snapshot) =>
  digest([
    copy,
    fingerprint(snap),
    snap.unique,
    snap.committed,
    ...(snap.merged && snap.unique.length ? ["landed"] : []),
  ]);
export const pending = (copy: Copy) => copy.transfers.find((entry) => !entry.accepted && !entry.cancelled);
export const releaseBranch = (item: Copy) =>
  item.legacy && !item.keep.includes("branch") ? item.target.branch : undefined;
export const live = (item: Copy) => !item.receipt && !item.retired;
export const kept = ({ keep, target }: Copy) =>
  keep.includes("checkout") || (!target.checkout && keep.includes("branch"));
export const marker = (id: string) => `cleanup: ${id}`;
export const conflicts = (items: Copy[], { repo, branch, checkout }: Target) =>
  items.filter(
    (item) =>
      live(item) &&
      item.target.repo === repo &&
      (item.target.branch === branch || (checkout !== undefined && item.target.checkout === checkout)),
  );

export function attachment(target: Target, snap: Awaited<ReturnType<typeof identity>>) {
  const log = branchLog(target);
  check(log.hash === snap.history, "Branch changed during attachment.");
  const initial =
    log.id && log.changes.length ? { log: log.id, count: log.changes.length, history: log.hash } : undefined;
  check(initial || snap.looseID, "Need the original branch reflog or loose ref.");
  return { attached: true as const, initial, looseID: snap.looseID };
}

export function priorAttachment(item: Copy, snap: Awaited<ReturnType<typeof identity>>) {
  const { target } = item;
  if (!target.checkout || item.attached || item.legacy || snap.creation?.action === marker(item.id)) return;
  const proof = attachment(target, snap);
  const log = `${target.repo}/.git/logs/${ref(target.branch)}`;
  check(
    proof.initial &&
      snap.admin &&
      lstatSync(log, { bigint: true }).birthtimeNs <
        lstatSync(`${target.checkout}/.git`, { bigint: true }).birthtimeNs &&
      headLog(snap.admin).changes[0]?.to === item.base &&
      branchLog(target).changes.some((change) => change.to === item.base),
    "Cannot establish the original attached branch. Leave it for review.",
  );
  Object.assign(item, proof);
}

export function recorded(item: Copy, snap: Awaited<ReturnType<typeof identity>>) {
  const { checkout } = item.target;
  check(
    item.generation === (checkout ? snap.generation : snap.branchID) && item.main === snap.main,
    "This is not the recorded creation.",
  );
  check(!item.pilot, "Old pilot records are for recovery only.");
  if (item.legacy) {
    const log = branchLog(item.target);
    check(
      log.first === item.legacy.line &&
        log.id === item.legacy.log &&
        log.hash === snap.history &&
        snap.looseID === item.looseID,
      "Original branch creation no longer matches.",
    );
    return;
  }
  if (item.attached) {
    const log = branchLog(item.target);
    const { initial } = item;
    check(
      initial
        ? log.id === initial.log &&
            log.hash === snap.history &&
            digest(log.changes.slice(0, initial.count)) === initial.history
        : item.looseID && item.looseID === snap.looseID && snap.tip === item.base,
      "Attached branch identity changed.",
    );
    return;
  }
  if (checkout && item.keep.includes("branch")) return;
  if (snap.creation)
    check(snap.creation.action === marker(item.id) && snap.creation.to === item.base, "Branch was recreated.");
  else
    check(
      checkout || (snap.looseID && snap.looseID === item.looseID && snap.tip === item.base),
      "Branch creation evidence expired. Keep the branch for review.",
    );
}

const records = (db: Database): Copy[] =>
  db
    .query<{ data: string }, []>("SELECT data FROM copy ORDER BY rowid")
    .all()
    .map(({ data }) => JSON.parse(data));

export function copies(file: string) {
  const dir = vault(file);
  if (!exists(dir) || !exists(`${dir}/owners.db`)) return [];
  privateDir(dir);
  return opened(`${dir}/owners.db`, records);
}

export function matches(items: Copy[], input: Input, owner: string) {
  if (input.action === "leave") {
    check(input.checkout && path.isAbsolute(input.checkout), "Pass the absolute checkout path.");
    const found = items.filter((item) => live(item) && item.target.checkout === input.checkout);
    check(found.length === 1 && !found[0].pilot, "Need one recorded checkout.");
    return found[0];
  }
  const item = items.find(({ id }) => id === input.id);
  check(item && !item.pilot, "No creation record. Leave this copy for review.");
  check(
    !item.legacy || ["inspect", "keep", "unkeep", "release", "cancel", "resolve"].includes(input.action),
    "Registered copies cannot be reassigned or removed through apply.",
  );
  if (input.action === "release") {
    if (item.legacy)
      check(
        input.branch === releaseBranch(item),
        "For registered copies, repeat branch for both; omit it for checkout only.",
      );
    else
      check(input.branch === undefined || input.branch === item.target.branch, "The branch does not match this copy.");
  }
  const assigned = input.action === "accept" ? pending(item)?.to : item.owner;
  check(assigned === owner || input.action === "resolve" || input.action === "unkeep", "Not assigned to this root.");
  check(!item.receipt, `Already archived: ${item.receipt}`);
  check(!item.retired, "The original copy no longer exists.");
  return item;
}

export type Save = (item: Copy) => () => void;

export async function locked<T>(file: string, repo: string, run: (items: Copy[], save: Save) => Promise<T>) {
  const dir = prepare(file);
  const fd = openSync(
    `${dir}/${digest(repo)}.lock`,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const lock = spawn("/usr/bin/flock", ["-w", "120", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
    const [code] = await once(lock, "close");
    check(code === 0, "Another cleanup is using this project.");
    const db = new Database(`${dir}/owners.db`, { create: true });
    try {
      db.run(
        "PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS copy(id TEXT PRIMARY KEY,data TEXT)",
      );
      return await run(records(db), (item) => {
        check(item.target.repo === repo, "Project changed.");
        const { id } = item;
        const prior = db.query<{ data: string }, [string]>("SELECT data FROM copy WHERE id=?").get(id);
        const data = JSON.stringify(item);
        db.run("INSERT OR REPLACE INTO copy VALUES (?,?)", [id, data]);
        return () => {
          if (prior) db.run("UPDATE copy SET data=? WHERE id=? AND data=?", [prior.data, id, data]);
          else db.run("DELETE FROM copy WHERE id=? AND data=?", [id, data]);
        };
      });
    } finally {
      db.close();
    }
  } finally {
    closeSync(fd);
  }
}

const plugin = (name: string) => `plugin:${Buffer.from(name, "utf16le").swap16().toString("hex")}:`;
const tasks = `${plugin("done")}task/`;
export type Left = { dir: string; at: number };
export const signoff = (root: string, dir: string) => `left/${root}/${hash(dir)}`;
const is = activity("s");
type Use = {
  root: string;
  dir: string;
  at: number | null;
  updated: number;
  call: string | null;
  status: string | null;
};
type Session = {
  id: string;
  root: string;
  directory: string;
  cwd: string | null;
  title: string | null;
  closed: number;
  active: number;
  otherActivity: number;
  held: number;
  role: string | null;
  metadata: string | null;
};

export function hiddenSessions(links: Link[]) {
  const ids = new Set(links.map(({ id }) => id));
  const hidden = links.filter(
    (link) => flagged(link) || [link.parent, link.fork].some((id) => id !== null && !ids.has(id)),
  );
  return below(
    links,
    hidden.map(({ id }) => id),
  );
}

export function roster(file: string) {
  return opened(file, (db) => {
    const links = db
      .query<Link, []>("SELECT id, parent_id AS parent, fork_session_id AS fork, title FROM session_v2")
      .all();
    const sessions = db
      .query<Session, []>(`
      WITH RECURSIVE family(id,root) AS (
        SELECT id,id FROM session_v2 WHERE parent_id IS NULL
        UNION ALL SELECT s.id,f.root FROM session_v2 s JOIN family f ON s.parent_id=f.id
      ), activity AS (
        SELECT s.*, (${is.compacting} OR ${is.suspended} OR EXISTS (SELECT 1 FROM ${is.jobs})
          OR EXISTS (SELECT 1 FROM ${is.inbox} AND NOT (type IS 'synthetic' AND payload ->> '$.metadata.source' IS 'done'
            AND coalesce(payload ->> '$.metadata.state','') IN ('closed','research','archived')))) AS otherActivity
        FROM session_v2 s
      )
      SELECT s.id, f.root, s.directory,
        s.metadata ->> '$."$opencode_experimental_cwd".absolute' AS cwd, s.title,
        s.metadata -> '$.sessionRole' AS role, s.time_archived IS NOT NULL OR s.metadata -> '$.closed' IS NOT NULL AS closed,
        (${is.busy} OR s.otherActivity) AS active, s.otherActivity,
        r.metadata -> '$.park' IS NOT NULL AND r.metadata -> '$.park.check' IS NULL OR r.revert IS NOT NULL AS held,
        CASE WHEN s.id = f.root AND (r.metadata -> '$.parkHold' IS NOT NULL OR r.metadata -> '$.workflowStop' IS NOT NULL)
          THEN json_object('parkHold',r.metadata -> '$.parkHold','workflowStop',r.metadata -> '$.workflowStop') END AS metadata
      FROM family f JOIN activity s ON s.id=f.id JOIN session_v2 r ON r.id=f.root
      WHERE s.metadata -> '$.closed' IS NULL OR s.id = f.root OR active`)
      .all();
    const roots = new Map(sessions.filter((row) => row.id === row.root).map((row) => [row.id, row]));
    for (const row of roots.values()) {
      if (!row.metadata) continue;
      const root = { id: row.id, metadata: JSON.parse(row.metadata) };
      if (holds(db, root) || halts(db, root)) row.held = 1;
    }
    const used = db
      .query<Use, [string, string]>(`
      SELECT substr(key,length(?1)+1,instr(substr(key,length(?1)+1),'/')-1) AS root,
        coalesce(value ->> '$.dir',value ->> '$') AS dir, value ->> '$.at' AS at,
        time_updated AS updated, value ->> '$.callID' AS call,
        CASE WHEN value ->> '$.messageID' IS NOT NULL THEN coalesce((
          SELECT iif(EXISTS (SELECT 1 FROM job WHERE session_id=m.session_id AND status='running'
            AND id=p.value ->> '$.state.metadata.shellID'), 'running', coalesce(p.value ->> '$.state.status','running'))
          FROM session_message m LEFT JOIN json_each(${content("m")}) p
            ON p.value ->> '$.type' = 'tool' AND p.value ->> '$.id' = kv.value ->> '$.callID'
          WHERE m.id = kv.value ->> '$.messageID' AND m.session_id = kv.value ->> '$.session'
            AND m.type = 'assistant' AND (m.data ->> '$.time.completed' IS NULL OR p.value ->> '$.state.status' != 'running')
        ),(SELECT 'running' FROM job WHERE session_id=kv.value ->> '$.session' AND status='running')) END AS status
      FROM kv WHERE key GLOB ?2 AND instr(value,'/.worktrees/') > 0
        AND (value ->> '$.read' IS NOT 1 OR status IS 'running')`)
      .all(tasks, `${tasks}*`);
    const left = new Map<string, Left>();
    for (const row of db
      .query<Left & { id: string }, [string, string]>(`
        SELECT substr(key,length(?1)+1) AS id, value ->> '$.dir' AS dir, value ->> '$.at' AS at
        FROM kv WHERE key GLOB ?2 AND json_type(value,'$.at')='integer'`)
      .all(plugin("done"), `${plugin("done")}left/*`))
      left.set(row.id, row);
    return { sessions, roots, used, left, hidden: hiddenSessions(links) };
  });
}

export const closed = (row?: Session) => !!row && (!!row.closed || !!tag(row.title ?? undefined)?.state);

type Roster = ReturnType<typeof roster>;

export function maintains(current: Roster, id: string) {
  const row = current.roots.get(id);
  return (
    !!row?.role &&
    !closed(row) &&
    !row.held &&
    !id.startsWith("ses_aut_") &&
    maintainer(recover({ id, metadata: { sessionRole: JSON.parse(row.role) } }))
  );
}

export function who(current: Roster, id: string) {
  if (current.hidden.has(id)) return "A hidden session";
  const row = current.roots.get(id) ?? current.sessions.find((session) => session.id === id);
  return row ? `${row.title ?? "Session"} (${id})` : "A hidden session";
}

function inside(checkout: string, value?: string | null) {
  if (!value) return false;
  const dir = path.resolve(value);
  if (within(dir, checkout)) return true;
  try {
    return within(located(dir), checkout);
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code)))
      return false;
    throw error;
  }
}

function checkCreator(item: Copy, current: Roster) {
  const creator = current.roots.get(item.creator);
  const proof = item.legacy!;
  check(creator && !creator.held, `${who(current, item.creator)} is missing or held.`);
  if (closed(creator))
    check(
      proof.merged && (proof.handoff || item.owner === item.creator),
      `${who(current, item.creator)} closed without a merged release.`,
    );
}

export type OwnerState = "open" | "closed" | "either" | "sweep";

export function occupants(item: Copy, current: Roster, snap: Snapshot, state: OwnerState = "open") {
  const { sessions, roots } = current;
  const root = roots.get(item.owner);
  check(root && !root.held, `${who(current, item.owner)} is missing or held.`);
  if (state === "sweep") check(maintains(current, item.owner), "Sweep requires an active Maintainer.");
  else
    check(state === "either" || closed(root) === (state === "closed"), `${who(current, item.owner)} must be ${state}.`);
  if (item.legacy) checkCreator(item, current);
  const handoff = pending(item);
  if (handoff) throw new Error(`Wait for ${who(current, handoff.to)} to accept the handoff.`);
  const dir = item.target.checkout;
  for (const row of sessions) {
    const from = roots.get(row.root);
    const lane = row.id !== row.root && (row.root === item.owner || closed(from));
    if (!row.active && (closed(row) || lane) && !from?.held) continue;
    if (dir && [row.directory, row.cwd].some((value) => inside(dir, value)))
      throw new Error(`Move ${who(current, row.id)} out of the checkout first.`);
  }
  const users = visitors(item, current, snap, state === "sweep");
  const busy = users.find((use) => use.unfinished);
  if (busy) throw new Error(`${who(current, busy.root)} has an unfinished call in this checkout.`);
  return users;
}

const applies = (item: Copy, dir: string, use: Use) =>
  use.status !== "error" && (use.at ?? item.at) >= item.at && inside(dir, use.dir);

const finished = (use: Use) => use.status !== "running" && (!use.call || use.status === "completed");

function covers(item: Copy, use: Use, left?: Left) {
  if (!left || left.dir !== item.target.checkout || item.at >= left.at || left.at > Date.now()) return false;
  return finished(use) && use.updated < left.at && (use.at ?? 0) <= left.at;
}

export function visitor(file: string, item: Copy, root: string, message: string) {
  const dir = item.target.checkout!;
  const { sessions, roots, used } = roster(file);
  const from = roots.get(root);
  check(from && !from.held && !closed(from), "Need an open, unheld visiting root.");
  for (const row of sessions) {
    if (row.root !== root) continue;
    check(row.id === root || !row.active, "Wait for your lanes to finish.");
    check(!inside(dir, row.directory) && !inside(dir, row.cwd), "Move your sessions out of the checkout first.");
  }
  const start = opened(file, (db) =>
    db
      .query<{ at: number }, [string, string]>(`
      SELECT time_created AS at FROM session_message WHERE session_id=?1 AND id=?2 AND type='assistant'
        AND NOT EXISTS (SELECT 1 FROM job WHERE session_id=?1 AND status='running')`)
      .get(root, message),
  );
  check(start && start.at <= Date.now(), "Wait for your jobs to finish and leave in a new call.");
  const left = { dir, at: start.at };
  const visits = used.filter((use) => use.root === root && applies(item, dir, use));
  check(visits.length, "No recorded use of this checkout by your root.");
  for (const use of visits)
    check(covers(item, use, left), "Wait for your checkout calls to finish and leave in a new message.");
  return left;
}

export type Visit = { root: string; held: boolean; busy: boolean; unfinished: boolean };

function cleared(item: Copy, use: Use, current: Roster, lane: boolean) {
  const root = current.roots.get(use.root);
  if (!root || (use.at ?? item.at) < item.at) return true;
  if (item.legacy?.handoff && use.root === item.creator)
    check(use.at && use.at <= item.legacy.handoff.at, `${who(current, use.root)} used the checkout after handoff.`);
  if (lane) return false;
  return (
    use.root === item.owner ||
    item.transfers.some((entry) => entry.by === use.root && entry.accepted && entry.accepted >= (use.at ?? 0)) ||
    (!root.active && closed(root)) ||
    covers(item, use, current.left.get(signoff(use.root, item.target.checkout!)))
  );
}

function sweepBlocker(authored: boolean, root: Session | undefined, lane: boolean, owner: string) {
  const busy = authored && root?.id === owner ? root.otherActivity : root?.active;
  if (lane || busy) return "is still active";
  if (!root || (closed(root) && !root.held)) return;
  if (!authored) return "used this zero-commit checkout";
}

export function visitors(item: Copy, current: Roster, snap: Snapshot, sweep = false) {
  const dir = item.target.checkout;
  if (!dir) return [];
  const authored =
    sweep &&
    branchLog(item.target).changes.some(({ action }) =>
      /^(?:commit|cherry-pick|revert|am)(?: \([^)]+\))?:/u.test(action),
    );
  const lanes = new Set(current.sessions.filter((row) => row.active && row.id !== row.root).map((row) => row.root));
  const found = new Map<string, Visit>();
  for (const use of current.used) {
    const done = finished(use);
    if (use.status === "error" || (snap.merged && !sweep && done) || !inside(dir, use.dir)) continue;
    const from = current.roots.get(use.root);
    const lane = lanes.has(use.root);
    if (done && sweep) {
      const blocker = sweepBlocker(authored, from, lane, item.owner);
      if (blocker) throw new Error(`${who(current, use.root)} ${blocker}.`);
      continue;
    }
    if (done) {
      if (cleared(item, use, current, lane)) continue;
      check(
        use.root !== item.owner && !(item.legacy && use.root === item.creator),
        `${who(current, use.root)} is still active.`,
      );
    }
    found.set(use.root, {
      root: use.root,
      held: !!from?.held,
      busy: lane || !!from?.active,
      unfinished: !done || !!found.get(use.root)?.unfinished,
    });
  }
  return [...found.values()];
}

function identified(item: Copy, snap: Snapshot, body: string) {
  const { branch, checkout } = item.target;
  const names = new RegExp(`(?<![\\w./-])${RegExp.escape(branch)}(?![\\w/-]|\\.\\w)`, "u").test(body);
  const here = checkout && new RegExp(`(?<![\\w./-])${RegExp.escape(checkout)}(?![\\w/-]|\\.\\w)`, "u").test(body);
  const ids = /\b[\da-f]{7,40}\b/gu;
  const tip = [...body.matchAll(ids)].some(([id]) => snap.tip.startsWith(id));
  if (!here && !(names && tip)) return false;
  const line = checkout ? body.replaceAll(checkout, "") : body;
  return /\p{L}/u.test(line.replaceAll(branch, "").replaceAll(ids, ""));
}

export function evidence(
  file: string,
  item: Copy,
  snap: Snapshot,
  { decision, reason, message }: { decision: string; reason: string; message: string },
) {
  const row = opened(file, (db) =>
    db
      .query<{ at: number; body: string }, [string, string, string]>(`
      SELECT m.time_created AS at,
        CASE WHEN m.type = 'user' THEN m.data ->> '$.text'
          ELSE (SELECT group_concat(CASE
            WHEN p.value ->> '$.type' = 'text' THEN p.value ->> '$.text'
            WHEN p.value ->> '$.type' = 'tool' AND p.value ->> '$.name' = 'mail'
              AND p.value ->> '$.state.status' = 'completed' AND p.value ->> '$.state.metadata.from' = ?1
              THEN p.value ->> '$.state.metadata.body' END, char(10)) FROM json_each(${content("m")}) p) END AS body
      FROM session_message m WHERE m.session_id=?1 AND m.id=?2 AND m.type IN ('assistant','user')
        AND m.seq < (SELECT seq FROM session_message WHERE session_id=?1 AND id=?3)`)
      .get(item.owner, decision, message),
  );
  check(row?.body, "Cite an earlier record in the owner's history.");
  const prior = item.release;
  const confirmed = prior && prior.message === message && prior.decision === decision && prior.reason === reason;
  const when = confirmed
    ? item.at
    : Math.max(item.at, snap.since, snap.copy && edited(snap.copy) ? snap.copy.latest : 0);
  check(row.at >= Math.floor(when), "The decision predates this version.");
  check(
    reason === reason.trim() && row.body.split(/\r?\n/u).includes(reason),
    "Quote the full earlier decision line exactly.",
  );
  check(
    identified(item, snap, reason),
    "Explain why and name this checkout or the branch and tip on the decision line.",
  );
  check(
    !/(?<![\w./-])(?:keep|retain|preserve|hold|(?:not(?: to)?|never|don['’]t)\s+(?:remove|archive|discard|delete|drop|clean up))\b/iu.test(
      reason,
    ),
    "The decision may require keeping this copy. Leave it for review.",
  );
}

export function running({ file, owner, message, busy, cancelled, input }: Job) {
  check(!Atomics.load(cancelled, 0), "Interrupted cleanup.");
  const row = opened(file, (db) => {
    check(!halted(db, owner), "Workflow is on hold.");
    return db
      .query(`SELECT 1 FROM session_v2 s JOIN session_message m ON s.id=m.session_id
      WHERE s.id=? AND m.id=? AND s.time_busy=? AND s.time_busy>coalesce(s.time_idle,0)
        AND s.parent_id IS NULL AND s.time_archived IS NULL AND s.revert IS NULL
        AND s.time_compacting IS NULL AND s.metadata -> '$.park' IS NULL AND s.metadata -> '$.closed' IS NULL
        AND NOT EXISTS (SELECT 1 FROM ${is.inbox})
        AND NOT EXISTS (SELECT 1 FROM kv WHERE key GLOB '${plugin("question")}q/*' AND value ->> '$.root'=s.id
          AND value ->> '$.state'='open' AND value -> '$.read' IS NOT NULL)
        AND (?=0 OR (s.metadata ->> '$.sessionRole.root'=s.id AND s.metadata ->> '$.sessionRole.role'='contributor'
          AND s.metadata ->> '$.sessionRole.term'='ongoing'))
        AND NOT EXISTS (SELECT 1 FROM session_message newer WHERE newer.session_id=s.id AND newer.seq>m.seq
          AND newer.type IN ('user','synthetic','idle','location-switched','compaction'))`)
      .get(owner, message, busy, Number(input.action === "resolve" || input.action === "sweep"));
  });
  check(row, "Cleanup turn changed. Inspect again.");
}
