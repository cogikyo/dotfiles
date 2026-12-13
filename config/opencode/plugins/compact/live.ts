import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "@opencode/plugin";
import { Option, Schema } from "effect";
import { type Ledger, flat } from "../mail/mail.ts";
import { ledger as readLedger, opened } from "../mail/store.ts";
import { MAX_CHARS } from "../retitle/case.ts";
import { Park } from "../sessions/park.ts";
import { conceal, type Link } from "../sessions/query.ts";
import { split, tag } from "../sessions/tags.ts";
import { children, fact } from "../workflow/progress.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { status } from "../workflow/state.ts";
import { render } from "./checkpoint.ts";
import { history } from "./history.ts";
import type { Root } from "./peers.ts";

const run = promisify(execFile);
const LINES = 200;
const TIMEOUT = 2000;

type Context = Plugin.Context;
type Info = Awaited<ReturnType<Context["session"]["get"]>>;

export type Notes =
  | { state: "written"; file: string; at: number; text: string }
  | { state: "missing"; file: string }
  | { state: "unreadable"; file: string; reason: string };

export type Automation = {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly trigger: string;
  readonly nextDueAt?: number;
  readonly expiresAt?: number;
  readonly action: string;
};

type AutomationRow = {
  id: string;
  name: string;
  trigger: string;
  tz: string;
  action: string;
  status: string;
  next_due_at: number | null;
  expires_at: number | null;
};

const AUTOMATIONS_SQL = `
  SELECT id, name, trigger, tz, action, status, next_due_at, expires_at
  FROM automation
  WHERE status IN ('active', 'paused')
    AND (session_id = ?1 OR json_extract(action, '$.to.session') = ?1)
  ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, next_due_at IS NULL, next_due_at, id`;

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

function short(value: string, cap = 80) {
  const text = flat(value);
  return text.length <= cap ? text : `${text.slice(0, cap - 1)}…`.toWellFormed();
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function summarizeTrigger(raw: string, fallbackTz: string) {
  const parsed = parseObject(raw);
  if (!parsed || typeof parsed.type !== "string") return "unknown";
  const tz = typeof parsed.tz === "string" && parsed.tz.trim() ? short(parsed.tz, 48) : short(fallbackTz, 48);
  const zone = tz ? ` (${tz})` : "";
  if (parsed.type === "at" && typeof parsed.at === "string") return `at ${short(parsed.at, 64)}${zone}`;
  if (parsed.type === "every" && typeof parsed.every === "string") return `every ${short(parsed.every, 64)}`;
  if (parsed.type === "cron" && typeof parsed.cron === "string") return `cron \`${short(parsed.cron, 64)}\`${zone}`;
  if (parsed.type === "event" && typeof parsed.server === "string" && typeof parsed.event === "string")
    return `event ${short(parsed.server, 48)}/${short(parsed.event, 48)}`;
  return short(parsed.type, 32);
}

function summarizeAction(raw: string) {
  const parsed = parseObject(raw);
  if (!parsed || typeof parsed.type !== "string") return "unknown";
  if (parsed.type === "prompt") {
    const to = isRecord(parsed.to) ? parsed.to : undefined;
    if (to && typeof to.session === "string") return `prompt -> \`${short(to.session, 64)}\``;
    if (to && typeof to.subagent === "string") {
      const model = typeof to.model === "string" && to.model.trim() ? ` (${short(to.model, 64)})` : "";
      return `prompt -> subagent \`${short(to.subagent, 64)}\`${model}`;
    }
    return "prompt";
  }
  if (parsed.type === "code" || parsed.type === "shell") return parsed.type;
  return short(parsed.type, 32);
}

export function automations(sessionID: string, file: string): Automation[] {
  return opened(file, (db) => {
    const table = db
      .query<{ ok: number }, []>("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'automation'")
      .get();
    if (!table) return [];
    return db
      .query<AutomationRow, [string]>(AUTOMATIONS_SQL)
      .all(sessionID)
      .map((row) => ({
        id: row.id,
        name: short(row.name, 80),
        status: row.status,
        trigger: summarizeTrigger(row.trigger, row.tz),
        ...(typeof row.next_due_at === "number" && Number.isFinite(row.next_due_at)
          ? { nextDueAt: row.next_due_at }
          : {}),
        ...(typeof row.expires_at === "number" && Number.isFinite(row.expires_at) ? { expiresAt: row.expires_at } : {}),
        action: summarizeAction(row.action),
      }));
  });
}

export function standing(sessionID: string) {
  return path.join(homedir(), ".local/state/opencode/standing", `${sessionID}.md`);
}

export async function notes(sessionID: string): Promise<Notes> {
  const file = standing(sessionID);
  try {
    const info = await stat(file);
    if (!info.isFile()) return { state: "unreadable", file, reason: "not a regular file" };
    return { state: "written", file, at: info.mtimeMs, text: await readFile(file, "utf8") };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { state: "missing", file };
    return { state: "unreadable", file, reason: explain(error) };
  }
}

export async function build(
  ctx: Context,
  sessionID: string,
  file: string,
  fail: (what: string, error: unknown) => void,
  hasImages = false,
) {
  const section = <T>(what: string, work: () => Promise<T>): Promise<T | string> =>
    within(5000, work()).catch((error: unknown) => {
      fail(`checkpoint ${what}`, error);
      return `Unavailable: ${error instanceof Error ? error.message : JSON.stringify(error)}`;
    });
  const at = Date.now();
  const [entries, flow, openLanes, scheduled, mail, sessions, repo, standingNotes] = await Promise.all([
    section("history", async () => history(sessionID, file)),
    section("workflow", () => tracked(ctx, sessionID)),
    section("lanes", () => lanes(ctx, sessionID)),
    section("automations", async () => automations(sessionID, file)),
    section("mail", async () => readLedger(sessionID, file)),
    section("sessions", async () => inventory(file)),
    section("git", async () => git((await ctx.session.get({ sessionID })).location.directory)),
    section("standing", () => notes(sessionID)),
  ]);
  return render({
    sessionID,
    at,
    workflow: flow,
    lanes: openLanes,
    automations: scheduled,
    mail: typeof sessions === "string" ? sessions : screened(mail, sessions.hidden),
    roots: typeof sessions === "string" ? sessions : sessions.roots,
    git: repo,
    history: entries,
    notes: standingNotes,
    hasImages,
  });
}

export async function within<T>(ms: number, work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function tracked(ctx: Context, sessionID: string) {
  const { flow } = await ctx.rpc(workflow).state({ sessionID });
  if (!flow) return "No workflow is stored.";
  return status(flow, await children((id) => ctx.session.get({ sessionID: id }), flow.links));
}

export async function list(ctx: Context, parentID: string, cursor?: string): Promise<Info[]> {
  const page = await ctx.session.list({ parentID, cursor, limit: 200 });
  return page.cursor.next ? [...page.data, ...(await list(ctx, parentID, page.cursor.next))] : page.data;
}

export async function lanes(ctx: Context, sessionID: string) {
  const found = await list(ctx, sessionID);
  const open = found.filter(
    (child): child is Info & { metadata: { lane: string } } =>
      typeof child.metadata?.lane === "string" && child.metadata.closed === undefined,
  );
  const closed = found.length - open.length;
  const rows = open.map(
    (child) =>
      `- \`${child.metadata.lane}\` (${child.agent ?? "no agent"}, \`${child.id}\`): ${fact(child)?.lane ?? "not started"}`,
  );
  return [
    rows.length ? rows.join("\n") : "No open lanes.",
    ...(closed ? [`${closed} closed lanes not listed.`] : []),
  ].join("\n");
}

type Session = Link & { active: number; park: string | null };
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Park));
const links = `
  SELECT id, parent_id AS parent, fork_session_id AS fork, title,
    parent_id IS NULL AND time_archived IS NULL AND
      iif(json_valid(metadata), json_type(metadata, '$.closed') IS NULL, metadata IS NULL) AS active,
    iif(parent_id IS NULL AND json_valid(metadata), metadata -> '$.park', NULL) AS park
  FROM session_v2`;

function inventory(file: string) {
  const sessions = opened(file, (db) => db.query<Session, []>(links).all());
  const hidden = conceal(sessions);
  const roots = new Map<string, Root>();
  for (const { id, active, title, park } of sessions) {
    if (!active || hidden.has(id) || id.startsWith("ses_aut_") || tag(title ?? undefined)?.state) continue;
    const wake = park ? Option.getOrUndefined(decode(park))?.wake : undefined;
    const name = short(split(title ?? "").plain, MAX_CHARS);
    roots.set(id, { name, on: wake?.kind === "blocked" ? wake.on : undefined });
  }
  return { hidden, roots };
}

function screened(ledger: Ledger | string, hidden: Set<string>) {
  if (typeof ledger === "string") return ledger;
  return {
    received: ledger.received.filter(({ mail }) => !hidden.has(mail.from)),
    sent: ledger.sent.filter(({ mail }) => !hidden.has(mail.to)),
    unreachable: ledger.unreachable.filter((id) => !hidden.has(id)),
  };
}

export async function git(directory: string) {
  const call = (...args: string[]) =>
    run("git", ["-C", directory, "--no-optional-locks", ...args], { timeout: TIMEOUT, maxBuffer: 4 * 1024 * 1024 });
  const [changes, worktrees] = await Promise.allSettled([
    call("status", "--short", "--branch"),
    call("worktree", "list"),
  ]);
  if (changes.status === "rejected" && /not a git repository/iu.test(explain(changes.reason)))
    return `Not a Git repository: \`${directory}\`.`;
  return [
    `Directory: \`${directory}\``,
    block("git status --short --branch", changes),
    block("git worktree list", worktrees),
  ].join("\n\n");
}

function block(command: string, result: PromiseSettledResult<{ stdout: string }>) {
  if (result.status === "rejected") return `\`${command}\` failed: ${explain(result.reason)}`;
  const lines = result.value.stdout.trimEnd().split("\n");
  const shown = lines.slice(0, LINES);
  const cut = lines.length > LINES ? [`[omitted: ${lines.length - LINES} more lines]`] : [];
  return [`\`${command}\`:`, "```", ...shown, "```", ...cut].join("\n");
}

function explain(error: unknown) {
  if (typeof error === "object" && error !== null && "killed" in error && error.killed)
    return `timed out after ${TIMEOUT / 1000}s`;
  const stderr = typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr) : "";
  const text = stderr.trim() || (error instanceof Error ? error.message : String(error));
  return text.split("\n").find((line) => line.trim()) ?? text;
}
