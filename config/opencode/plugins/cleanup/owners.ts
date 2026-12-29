import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, openSync } from "node:fs";
import path from "node:path";
import { located, within } from "../guard/paths.ts";
import { opened } from "../mail/store.ts";
import { halted, halts, holds } from "../sessions/hold.ts";
import { activity, content } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { prepare, privateDir, vault } from "./archive.ts";
import { branchLog, check, digest, exists, hash, type identity, type Target } from "./git.ts";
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
};

export type Copy = {
  id: string;
  target: Target;
  base: string;
  main: string;
  generation: string;
  looseID?: string;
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
  digest([copy, fingerprint(snap), snap.unique, snap.committed]);
export const pending = (copy: Copy) => copy.transfers.find((entry) => !entry.accepted && !entry.cancelled);
export const live = (item: Copy) => !item.receipt && !item.retired;
export const marker = (id: string) => `cleanup: ${id}`;
export const conflicts = (items: Copy[], { repo, branch, checkout }: Target) =>
  items.filter(
    (item) =>
      live(item) &&
      item.target.repo === repo &&
      (item.target.branch === branch || (checkout !== undefined && item.target.checkout === checkout)),
  );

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
    !item.legacy || ["inspect", "keep", "release"].includes(input.action),
    "Registered copies cannot be reassigned or deferred.",
  );
  check(item.legacy || input.branch === undefined, "Pass branch on release only for a registered checkout.");
  const assigned =
    input.action === "resolve" ? item.release?.to : input.action === "accept" ? pending(item)?.to : item.owner;
  check(assigned === owner, "Not assigned to this root.");
  check(!item.receipt, `Already archived: ${item.receipt}`);
  check(!item.retired, "The original copy no longer exists.");
  return item;
}

export type Save = (item: Copy) => void;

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
        db.run("INSERT OR REPLACE INTO copy VALUES (?,?)", [item.id, JSON.stringify(item)]);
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
  session: string | null;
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
  held: number;
  metadata: string | null;
};

export function roster(file: string) {
  return opened(file, (db) => {
    const sessions = db
      .query<Session, []>(`
      WITH RECURSIVE family(id,root) AS (
        SELECT id,id FROM session_v2 WHERE parent_id IS NULL
        UNION ALL SELECT s.id,f.root FROM session_v2 s JOIN family f ON s.parent_id=f.id
      )
      SELECT s.id, f.root, s.directory, s.metadata ->> '$."$opencode_experimental_cwd".absolute' AS cwd,
        r.title, r.time_archived IS NOT NULL OR r.metadata -> '$.closed' IS NOT NULL AS closed,
        (${is.busy} OR ${is.compacting} OR ${is.suspended} OR EXISTS (SELECT 1 FROM ${is.jobs})
          OR EXISTS (SELECT 1 FROM ${is.inbox} AND NOT (type IS 'synthetic' AND payload ->> '$.metadata.source' IS 'done'
            AND coalesce(payload ->> '$.metadata.state','') IN ('closed','research','archived')))) AS active,
        r.metadata -> '$.park' IS NOT NULL OR r.revert IS NOT NULL AS held,
        CASE WHEN s.id = f.root AND (r.metadata -> '$.parkHold' IS NOT NULL OR r.metadata -> '$.workflowStop' IS NOT NULL)
          THEN json_object('parkHold',r.metadata -> '$.parkHold','workflowStop',r.metadata -> '$.workflowStop') END AS metadata
      FROM family f JOIN session_v2 s ON s.id=f.id JOIN session_v2 r ON r.id=f.root
      WHERE s.metadata -> '$.closed' IS NULL OR s.id = f.root`)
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
        time_updated AS updated, value ->> '$.session' AS session, value ->> '$.callID' AS call,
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
    return { sessions, roots, used, left };
  });
}

export const closed = (row?: Session) => !!row && (!!row.closed || !!tag(row.title ?? undefined)?.state);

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

export function available(file: string, item: Copy, afterClose = false) {
  const current = roster(file);
  const { sessions, roots } = current;
  const root = roots.get(item.owner);
  check(root && !root.held && closed(root) === afterClose, "Owner missing, held or not in the required state.");
  if (item.legacy) checkCreator(roots.get(item.creator), item.legacy);
  check(!pending(item), "Wait for acceptance of the handoff.");
  const dir = item.target.checkout;
  for (const row of sessions) {
    const own = row.root === item.owner;
    if (own && afterClose) check(!row.active, "Owner or lane still active.");
    if (!row.active && (closed(row) || (own && row.id !== row.root))) continue;
    if (dir && [row.directory, row.cwd].some((value) => inside(dir, value)))
      throw new Error("Move sessions out of the checkout first.");
  }
  if (dir) exclusive(item, dir, current);
}

function checkCreator(creator: Session | undefined, proof: Legacy) {
  check(creator && !creator.held, "Creator missing or held.");
  check(!closed(creator) || (proof.handoff && proof.merged), "Closed creators must have released merged work.");
}

function transferred(item: Copy, root: string, at: number | null) {
  if (item.legacy?.handoff && root === item.creator)
    check(at && at <= item.legacy.handoff.at, "Creator use does not predate the handoff.");
  return item.transfers.some((entry) => entry.by === root && entry.accepted && entry.accepted >= (at ?? 0));
}

const applies = (item: Copy, dir: string, use: Use) =>
  use.status !== "error" && (use.at ?? item.at) >= item.at && inside(dir, use.dir);

function covers(item: Copy, use: Use, left?: Left) {
  if (!left || left.dir !== item.target.checkout || item.at >= left.at || left.at > Date.now()) return false;
  if (use.call && use.status !== "completed") return false;
  return use.updated < left.at && (use.at ?? 0) <= left.at;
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
  for (const use of visits) {
    transferred(item, root, use.at);
    check(covers(item, use, left), "Wait for your checkout calls to finish and leave in a new message.");
  }
  return left;
}

function exclusive(item: Copy, dir: string, { sessions, roots, used, left }: ReturnType<typeof roster>) {
  const active = new Set(sessions.filter((row) => row.active).map((row) => row.id));
  for (const use of used) {
    const from = roots.get(use.root);
    if (!from || !applies(item, dir, use)) continue;
    const busy = use.session && active.has(use.session);
    check(!busy || use.status !== "running", "Another open or parked session has a call in this checkout.");
    if (use.root === item.owner && (!busy || use.session === item.owner)) continue;
    if (transferred(item, use.root, use.at)) continue;
    if ((!busy || use.session === use.root) && covers(item, use, left.get(signoff(use.root, dir)))) continue;
    if (!busy && closed(from)) continue;
    throw new Error("Another open or parked session used this checkout. Coordinate before cleanup.");
  }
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

export function released(file: string, item: Copy, offer?: string) {
  const record = item.release!;
  const before = opened(file, (db) =>
    db
      .query(`SELECT 1 FROM session_message m,json_each(${content("m")}) p
      WHERE m.session_id=?1 AND m.id=?2 AND m.type='assistant' AND p.value ->> '$.name'='cleanup'
        AND p.value ->> '$.state.status'='completed' AND p.value ->> '$.state.input.action'='release'
        AND p.value ->> '$.state.input.id'=?3 AND p.value ->> '$.state.input.snapshot'=?4
        AND p.value ->> '$.state.input.reason' IS ?5 AND p.value ->> '$.state.input.decision' IS ?6
        AND p.value ->> '$.state.input.to' IS ?7
        AND (?8 IS NULL OR m.seq < (SELECT seq FROM session_message WHERE session_id=?1 AND id=?8))`)
      .get(
        item.owner,
        record.message,
        item.id,
        record.snapshot,
        record.reason ?? null,
        record.decision ?? null,
        record.to ?? null,
        offer ?? null,
      ),
  );
  check(before, "Need the owner's exact release before the Finished offer.");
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
        AND (?=0 OR (s.metadata ->> '$.sessionRole.root'=s.id AND s.metadata ->> '$.sessionRole.term'='ongoing'))
        AND NOT EXISTS (SELECT 1 FROM session_message newer WHERE newer.session_id=s.id AND newer.seq>m.seq
          AND newer.type IN ('user','synthetic','idle','location-switched','compaction'))`)
      .get(owner, message, busy, Number(input.action === "resolve"));
  });
  check(row, "Cleanup turn changed. Inspect again.");
}
