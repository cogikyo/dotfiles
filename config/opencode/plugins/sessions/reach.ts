import { Database } from "bun:sqlite";
import { Schema } from "effect";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { mailbox, opened } from "../mail/store.ts";
import { below, flagged, type Link } from "./query.ts";
import { Reach } from "./rpc.ts";
import { readStats } from "./stats.ts";
import { stepsFile } from "./steps.ts";

const hour = 3_600_000;
const week = 168 * hour;
const home = homedir();
const reachFile = path.join(path.dirname(stepsFile), "reach.db");
const shellPath = new RegExp(`(?:${RegExp.escape(home)}|~|\\$HOME|\\$\\{HOME\\})/[\\p{L}\\p{N}_.@+/-]+`, "gu");
const repos = new Map<string, boolean>();

function project(input: string, directory = home) {
  const absolute = path.resolve(directory, input.replace(/^(?:~|\$HOME|\$\{HOME\})\//u, `${home}/`));
  if (!absolute.startsWith(`${home}/`)) return;
  const [first, second] = absolute.slice(home.length + 1).split("/", 2);
  if (first.startsWith(".")) return;
  const root = path.join(home, first);
  if (!second || repos.getOrInsertComputed(root, () => existsSync(path.join(root, ".git")))) return root;
  if (!second.startsWith(".")) return path.join(root, second);
}

type Call = {
  session: string;
  created: number;
  name: string;
  input: string | null;
  directory: unknown;
};

function* shell(input: Record<string, unknown>) {
  const workdir = input.workdir ?? input.Cwd;
  if (typeof workdir === "string") yield workdir;
  const command = input.command ?? input.CommandLine;
  if (typeof command === "string") yield* command.match(shellPath) ?? [];
}

export function* paths({ name, input: raw, directory }: Pick<Call, "name" | "input" | "directory">) {
  const input: Record<string, unknown> | null = raw && JSON.parse(raw);
  if (!input || typeof input !== "object") return;
  switch (name) {
    case "skill":
      if (typeof directory === "string" && path.isAbsolute(directory)) yield directory;
      break;
    case "shell":
    case "bash":
    case "run_command":
      yield* shell(input);
      break;
    case "patch":
    case "apply_patch":
      if (typeof input.patchText === "string")
        for (const match of input.patchText.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu))
          yield match[1];
      break;
    case "read":
    case "grep":
    case "glob":
    case "edit":
    case "write":
    case "multiedit":
    case "read_file":
    case "edit_file":
    case "write_file": {
      const target = input.path ?? input.filePath ?? input.Path;
      if (typeof target === "string") yield target;
    }
  }
}

type Session = Link & { directory: string; origin: string | null; created: number };
type Touch = { session: string; folder: string };
type Progress = { since: number; until: number; position: number; last: number; counted: number | null };
type Finished = { until: number; counted: number };

function inventory(source: Database) {
  const links = source
    .query<Session, []>(`
    SELECT id, parent_id AS parent, fork_session_id AS fork, title, directory, time_created AS created,
      iif(parent_id IS NULL AND json_valid(metadata), metadata ->> '$.origin', NULL) AS origin FROM session_v2`)
    .all();
  const sessions = new Map(links.map((s) => [s.id, s]));
  const privateIDs = links.filter(
    (s) => flagged(s) || [s.parent, s.fork].some((id) => id !== null && !sessions.has(id)),
  );
  const hidden = below(
    links,
    privateIDs.map((s) => s.id),
  );
  const roots = new Map<string, string>();
  for (const { id, parent, directory } of links) {
    if (parent || hidden.has(id)) continue;
    const folder = project(directory);
    if (folder) roots.set(id, folder);
  }
  return { sessions, hidden, roots, known: new Set(roots.values()) };
}

type Inventory = ReturnType<typeof inventory>;

const schema = `
  CREATE TABLE IF NOT EXISTS hours (
    hour INTEGER, session TEXT, folder TEXT, PRIMARY KEY (hour, session, folder)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS progress (
    since INTEGER, until INTEGER, position INTEGER, last INTEGER, counted INTEGER
  )`;

function start(source: Database, since: number, until: number): Progress {
  const bounds = source
    .query<Pick<Progress, "position" | "last">, [number]>(`
    SELECT coalesce((
      SELECT p.rowid FROM session_message m
      CROSS JOIN session_part p ON p.message_id=m.id
      CROSS JOIN session_v2 s ON s.id=m.session_id
      WHERE m.time_created<=?1 AND m.time_updated<=?1 AND s.time_created<=?1 AND p.time_created<=?1
      ORDER BY m.time_created DESC LIMIT 1
    ),0) AS position, coalesce(max(rowid),0) AS last FROM session_part`)
    .get(since)!;
  return { since, until, ...bounds, counted: null };
}

function scan(source: Database, table: Database, { sessions, known }: Inventory, progress: Progress) {
  const { since, until, last } = progress;
  const calls = source.query<Call, [number, number, number, number]>(`
    SELECT session_id AS session, time_created AS created, data ->> '$.name' AS name,
      data -> '$.state.input' AS input, data ->> '$.state.metadata.directory' AS directory
    FROM session_part
    WHERE rowid>?1 AND rowid<=?2 AND type='tool' AND time_created>?3 AND time_created<=?4 AND json_valid(data)`);
  const put = table.query("INSERT OR IGNORE INTO hours VALUES (?1, ?2, ?3)");
  const started = performance.now();
  let rows = 0;
  while (progress.position < last && performance.now() - started < 100) {
    const next = Math.min(last, progress.position + 64);
    const page = calls.all(progress.position, next, since, until);
    rows += page.length;
    for (const call of page) {
      const { session, created } = call;
      const owner = sessions.get(session);
      if (!owner || (owner.fork && created < owner.created)) continue;
      const bucket = until - Math.floor((until - created) / hour) * hour;
      for (const target of paths(call)) {
        const folder = project(target, owner.directory);
        if (folder && known.has(folder)) put.run(bucket, session, folder);
      }
    }
    progress.position = next;
  }
  return rows;
}

function batch(source: Database, table: Database, current: Inventory, end: number) {
  let saved = table.query<Progress, []>("SELECT * FROM progress ORDER BY until DESC LIMIT 1").get();
  if (saved && saved.until > end + hour) {
    table.run("DELETE FROM hours; DELETE FROM progress");
    saved = null;
  }
  if (saved && (saved.until > end || (saved.counted && saved.until === end))) return;
  const progress =
    saved && !saved.counted && saved.until > end - week
      ? saved
      : start(source, Math.max(saved?.until ?? 0, end - week), end);
  const rows = scan(source, table, current, progress);
  if (progress.position >= progress.last) {
    progress.counted = Date.now();
    table.run("DELETE FROM hours WHERE hour<=?1", [progress.until - week]);
  }
  table.run(progress.counted ? "DELETE FROM progress" : "DELETE FROM progress WHERE counted IS NULL");
  table.run("INSERT INTO progress VALUES (?1, ?2, ?3, ?4, ?5)", [
    progress.since,
    progress.until,
    progress.position,
    progress.last,
    progress.counted,
  ]);
  return { ...progress, rows };
}

function group(reached: Map<string, Set<string>>, roots: Map<string, string>, counted: number): Reach {
  const used = new Set<string>();
  for (const [id, targets] of reached) {
    used.add(roots.get(id)!);
    for (const target of targets) used.add(target);
  }
  const folders = [...used].toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const index = new Map(folders.map((folder, i) => [folder, i]));
  const grouped = new Map<string, { from: number; to: number[]; sessions: number }>();
  for (const [id, targets] of reached) {
    const from = index.get(roots.get(id)!)!;
    const to = Array.from(targets, (target) => index.get(target)!).toSorted((a, b) => a - b);
    grouped.getOrInsertComputed(`${from}:${to.join()}`, () => ({ from, to, sessions: 0 })).sessions++;
  }
  const groups = [...grouped.values()].toSorted((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    for (let i = 0; i < Math.min(a.to.length, b.to.length); i++) if (a.to[i] !== b.to[i]) return a.to[i] - b.to[i];
    return a.to.length - b.to.length;
  });
  return { counted_at: new Date(counted).toISOString(), folders, groups };
}

function snapshot(store: string, current: Inventory, table: Database) {
  const { until, counted, touches } = table.transaction(() => {
    const finished = table.query<Finished, []>("SELECT until, counted FROM progress WHERE counted IS NOT NULL").get();
    if (!finished) throw new Error("reach: still building");
    return {
      ...finished,
      touches: table
        .query<Touch, [number, number]>("SELECT DISTINCT session, folder FROM hours WHERE hour>?1 AND hour<=?2")
        .all(finished.until - week, finished.until),
    };
  })();
  const { sessions, roots, known, hidden } = current;
  const reached = new Map<string, Set<string>>();
  function add(id: string, target?: string) {
    if (!target || !known.has(target) || hidden.has(id)) return;
    let session = sessions.get(id);
    while (session?.parent) session = sessions.get(session.parent);
    if (!session || !roots.has(session.id) || roots.get(session.id) === target) return;
    reached.getOrInsertComputed(session.id, () => new Set()).add(target);
  }
  for (const { session, folder } of touches) add(session, folder);
  for (const { id, origin, created } of sessions.values())
    if (origin && created > until - week && created <= until && roots.has(id)) add(id, roots.get(origin));
  const mail = opened(mailbox(store), (db) =>
    db
      .query<{ sender: string; recipient: string }, [string, number, number]>(`
      SELECT sender, recipient FROM receipt INDEXED BY recent
      WHERE host=?1 AND status='delivered' AND delivered>?2 AND delivered<=?3
        AND sender<>recipient AND route<>'notice'`)
      .all(realpathSync(store), until - week, until),
  );
  for (const { sender, recipient } of mail) {
    add(sender, roots.get(recipient));
    add(recipient, roots.get(sender));
  }
  return group(reached, roots, counted);
}

function count(store: string, target: string, end: number, fill: boolean) {
  const deadline = fill ? Infinity : performance.now() + 800;
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  closeSync(openSync(target, "a", 0o600));
  using table = new Database(target, { strict: true });
  table.run("PRAGMA busy_timeout = 500");
  table.run(schema);
  return opened(store, (source) => {
    const current = inventory(source);
    const advance = table.transaction(() => batch(source, table, current, end));
    do {
      const before = performance.now();
      const progress = advance.immediate();
      if (!progress) break;
      if (fill) console.error(`reach: ${progress.rows} tool rows in ${(performance.now() - before).toFixed(1)} ms`);
      if (progress.counted && progress.until === end) break;
    } while (performance.now() < deadline);
    return snapshot(store, current, table);
  });
}

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reach));
export const readReach = (store: string, signal: AbortSignal, file = reachFile) =>
  readStats<Reach>(store, signal, { name: "reach", url: import.meta.url, timeout: 1800, steps: file, decode });

if (import.meta.main) {
  const [, , store, target, mode, at] = process.argv;
  const end = at === undefined ? Math.floor(Date.now() / hour) * hour : Number(at);
  if (!store || !target || (mode && mode !== "fill") || !Number.isSafeInteger(end) || end <= week)
    throw new Error("usage: reach.ts <opencode.db> <reach.db> [fill [end-ms]]");
  process.stdout.write(JSON.stringify(count(store, target, end, mode === "fill")));
}
