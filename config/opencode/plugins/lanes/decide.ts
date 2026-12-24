import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { Goal } from "@opencode/schema/goal";
import { read } from "../mail/mail.ts";
import type { Child } from "../workflow/progress.ts";
import { status, type Flow } from "../workflow/state.ts";

export const DECIDER = "verify/decide";

const GIT_TIMEOUT = 2000;
const EXCERPT_MAX = 180;
const STARTERS_HEAD = 4;
const STARTERS_TAIL = 8;

const execGit = promisify(execFile);

export type Field<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export type GoalInfo = Pick<Goal.State, "status" | "objective" | "rounds" | "maxRounds" | "reason">;

export type WorkflowInfo = {
  readonly flow?: Flow;
  readonly lanes?: Readonly<Record<string, Child>>;
};

export type RepoInfo =
  | {
      readonly kind: "git";
      readonly directory: string;
      readonly toplevel: string;
      readonly linked: boolean;
      readonly mainRepo?: string;
      readonly branch?: string;
      readonly head?: string;
      readonly branchError?: string;
    }
  | { readonly kind: "plain"; readonly directory: string };

export type ContextMessage = {
  readonly type: string;
  readonly text?: string;
  readonly description?: string;
  readonly status?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly files?: readonly unknown[];
};

export type DecideContext = {
  readonly parentSessionID: string;
  readonly goal: Field<GoalInfo | null | undefined>;
  readonly workflow: Field<WorkflowInfo>;
  readonly repo: Field<RepoInfo>;
  readonly starters: Field<readonly string[]>;
};

export type GitExec = (args: readonly string[]) => Promise<{ readonly stdout: string }>;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function clip(text: string, max = EXCERPT_MAX): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return `${chars
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
}

function prop(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

export function explain(error: unknown, timeoutMS?: number): string {
  if (prop(error, "killed") && timeoutMS) return `timed out after ${timeoutMS / 1000}s`;
  const stderr = str(prop(error, "stderr"));
  const message = error instanceof Error ? error.message : (str(prop(error, "message")) ?? String(error));
  const text = stderr ?? message;
  return text.split("\n").find((line) => line.trim()) ?? text;
}

export function formatGoal(field: Field<GoalInfo | null | undefined>): string[] {
  if (!field.ok) return [`Goal: unavailable: ${field.reason}`];
  if (!field.value) return ["Goal: none"];
  const { status: state, objective, rounds, maxRounds, reason } = field.value;
  const meta = [`rounds ${rounds}/${maxRounds}`, ...(reason ? [`reason: ${clip(reason, 200)}`] : [])].join(", ");
  return [`Goal: ${state} (${meta})`, "Goal objective:", objective];
}

export function formatWorkflow(field: Field<WorkflowInfo>): string[] {
  if (!field.ok) return [`Workflow: unavailable: ${field.reason}`];
  if (!field.value.flow) return ["Workflow: none"];
  try {
    return ["Workflow:", status(field.value.flow, field.value.lanes ?? {})];
  } catch (error) {
    return [`Workflow: unavailable: ${explain(error)}`];
  }
}

export function parseRevParse(directory: string, stdout: string) {
  const [toplevel, gitDir, commonDir] = stdout.trim().split("\n");
  if (!toplevel || !gitDir || !commonDir) return undefined;
  const linked = path.resolve(gitDir) !== path.resolve(commonDir);
  const mainRepo = linked ? (path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir) : undefined;
  return { directory, toplevel, linked, mainRepo };
}

async function readBranch(
  current: PromiseSettledResult<{ readonly stdout: string }>,
  run: GitExec,
): Promise<{ readonly branch?: string; readonly head?: string; readonly branchError?: string }> {
  if (current.status === "rejected") return { branchError: explain(current.reason, GIT_TIMEOUT) };
  const branch = current.value.stdout.trim() || undefined;
  if (branch) return { branch };
  try {
    return { head: (await run(["rev-parse", "--short", "HEAD"])).stdout.trim() || undefined };
  } catch {
    return {};
  }
}

export async function readRepo(directory: string, exec?: GitExec): Promise<Field<RepoInfo>> {
  const run: GitExec =
    exec ??
    ((args) =>
      execGit("git", ["-C", directory, "--no-optional-locks", ...args], {
        timeout: GIT_TIMEOUT,
        maxBuffer: 256 * 1024,
      }));
  const [rev, current] = await Promise.allSettled([
    run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]),
    run(["branch", "--show-current"]),
  ]);
  if (rev.status === "rejected") {
    const reason = explain(rev.reason, GIT_TIMEOUT);
    if (/not a git repository/iu.test(reason)) return { ok: true, value: { kind: "plain", directory } };
    return { ok: false, reason };
  }
  const parsed = parseRevParse(directory, rev.value.stdout);
  if (!parsed) return { ok: false, reason: "unexpected git rev-parse output" };
  const ref = await readBranch(current, run);
  return { ok: true, value: { kind: "git", ...parsed, ...ref } };
}

export function formatRepo(field: Field<RepoInfo>): string[] {
  if (!field.ok) return [`Repo: unavailable: ${field.reason}`];
  const info = field.value;
  if (info.kind === "plain") return [`Repo: ${info.directory} (not a git repo)`];
  const worktree = info.linked ? `linked (main repo: ${info.mainRepo})` : "no";
  const branch = info.branchError
    ? `unavailable (${info.branchError})`
    : (info.branch ?? (info.head ? `detached (${info.head})` : "unknown"));
  return [
    "Repo:",
    `  directory: ${info.directory}`,
    `  toplevel: ${info.toplevel}`,
    `  worktree: ${worktree}`,
    `  branch: ${branch}`,
  ];
}

function syntheticLabel(meta: Readonly<Record<string, unknown>> | undefined): string {
  const source = str(meta?.source);
  const state = str(meta?.state);
  if (source === "subagent") {
    const detail = [str(meta?.agent), state].filter(Boolean).join(" ");
    return detail ? `synthetic (subagent: ${detail})` : "synthetic (subagent)";
  }
  if (source === "mail") {
    const detail = [read(meta)?.level === "urgent" ? "urgent" : undefined, str(meta?.kind)].filter(Boolean).join(" ");
    return detail ? `synthetic (mail: ${detail})` : "synthetic (mail)";
  }
  if (source) return state ? `synthetic (${source}: ${state})` : `synthetic (${source})`;
  return "synthetic";
}

function combine(desc: string, text: string): string {
  const head = clip(desc, 80);
  const body = clip(text, 140);
  return body.includes(head) ? body : `${head} — ${body}`;
}

function mailFallback(meta: Readonly<Record<string, unknown>> | undefined, text: string | undefined): string {
  const header = [str(meta?.sender), str(meta?.subject)].filter(Boolean).join(": ");
  return header || text || "(empty)";
}

function syntheticBody(message: ContextMessage): string {
  const meta = message.metadata;
  const source = str(meta?.source);
  const desc = str(message.description) ?? str(meta?.description);
  const text = str(message.text);
  if (source === "mail") return clip(desc ?? mailFallback(meta, text));
  if (desc && text && (source === "question" || source === "goal")) return combine(desc, text);
  return clip(desc ?? text ?? "(empty)");
}

function userLabel(meta: Readonly<Record<string, unknown>> | undefined): string {
  const auto = meta?.automation;
  if (!auto) return "user";
  const tag = str(prop(auto, "name")) ?? str(prop(auto, "id"));
  return tag ? `automation (${clip(tag, 60)})` : "automation";
}

function formatStarter(message: ContextMessage): string {
  if (message.type === "user") {
    const label = userLabel(message.metadata);
    const text = str(message.text);
    const count = message.files?.length ?? 0;
    const body = text ? clip(text) : count ? `[${count} attachment${count === 1 ? "" : "s"}]` : "(empty)";
    return `- ${label}: ${body}`;
  }
  return `- ${syntheticLabel(message.metadata)}: ${syntheticBody(message)}`;
}

export function turnStarters(messages: readonly ContextMessage[]): string[] {
  const boundary = messages.findLastIndex(
    (message) => message.type === "idle" || (message.type === "compaction" && message.status !== "failed"),
  );
  const lines = messages
    .slice(boundary + 1)
    .filter((message) => message.type === "user" || message.type === "synthetic")
    .map(formatStarter);
  if (lines.length <= STARTERS_HEAD + STARTERS_TAIL) return lines;
  return [
    ...lines.slice(0, STARTERS_HEAD),
    `- … (${lines.length - STARTERS_HEAD - STARTERS_TAIL} more omitted)`,
    ...lines.slice(-STARTERS_TAIL),
  ];
}

export function formatStarters(field: Field<readonly string[]>): string[] {
  if (!field.ok) return [`Turn starters: unavailable: ${field.reason}`];
  if (!field.value.length) return ["Turn starters: none"];
  return ["Turn starters:", ...field.value];
}

export function formatDecideContext(data: DecideContext): string {
  return [
    "<decide-context>",
    `Parent session: ${data.parentSessionID}`,
    ...formatGoal(data.goal),
    ...formatRepo(data.repo),
    ...formatWorkflow(data.workflow),
    ...formatStarters(data.starters),
    "</decide-context>",
  ].join("\n");
}
