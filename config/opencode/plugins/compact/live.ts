import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "@opencode/plugin";
import type { Ledger } from "../mail/mail.ts";
import { ledger as readLedger, sessions } from "../mail/store.ts";
import { tag } from "../sessions/tags.ts";
import { children, fact } from "../workflow/progress.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { status } from "../workflow/state.ts";
import { render } from "./checkpoint.ts";
import { history } from "./history.ts";

const run = promisify(execFile);
const LINES = 200;
const TIMEOUT = 2000;

type Context = Plugin.Context;
type Info = Awaited<ReturnType<Context["session"]["get"]>>;

export type Notes =
  | { state: "written"; file: string; at: number; text: string }
  | { state: "missing"; file: string }
  | { state: "unreadable"; file: string; reason: string };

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
) {
  const section = <T>(what: string, work: () => Promise<T>): Promise<T | string> =>
    within(5000, work()).catch((error: unknown) => {
      fail(`checkpoint ${what}`, error);
      return `Unavailable: ${error instanceof Error ? error.message : JSON.stringify(error)}`;
    });
  const at = Date.now();
  const [entries, flow, openLanes, mail, repo, standingNotes] = await Promise.all([
    section("history", async () => history(sessionID, file)),
    section("workflow", () => tracked(ctx, sessionID)),
    section("lanes", () => lanes(ctx, sessionID)),
    section("mail", async () => screened(readLedger(sessionID, file), file)),
    section("git", async () => git((await ctx.session.get({ sessionID })).location.directory)),
    section("standing", () => notes(sessionID)),
  ]);
  return render({
    sessionID,
    at,
    workflow: flow,
    lanes: openLanes,
    mail,
    git: repo,
    history: entries,
    notes: standingNotes,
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

export function screened(ledger: Ledger, file: string): Ledger {
  const refused = new Set(
    sessions(file)
      .filter((session) => tag(session.title ?? undefined)?.flags.includes("refusals"))
      .map((session) => session.id),
  );
  return {
    ...ledger,
    received: ledger.received.filter(({ mail }) => !refused.has(mail.from)),
    sent: ledger.sent.filter(({ mail }) => !refused.has(mail.to)),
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
