import type { ExecFileException } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { Push } from "../publish/offer.ts";
import { expand } from "./paths.ts";
import { owners, plain } from "./policy.ts";
import { type Completion, exec } from "./release.ts";
import { text } from "./review.ts";

type Attempt = Pick<Completion, "sessionID" | "agent" | "messageID" | "id" | "input">;
export type Prepared = { command: string; target: string };
type Grant = { sessionID: string; command: string; time: number; call?: string };

const PUSHES = Symbol.for("opencode.publish.pushes");
const host = globalThis as typeof globalThis & { [PUSHES]?: Map<string, Grant> };
const grants = (host[PUSHES] ??= new Map());
const lifetime = 24 * 60 * 60 * 1000;

const expired = ({ time }: Grant) => Date.now() - time > lifetime;
const keyed = (sessionID: string, target: string) => `${sessionID} ${target}`;
const called = ({ messageID, id }: Attempt) => `${messageID} ${id}`;

async function read(signal: AbortSignal, dir: string, ...args: string[]) {
  try {
    return (await exec(signal, "-C", dir, ...args)).stdout.trimEnd();
  } catch (error) {
    const { code, killed, message, stderr } = error as ExecFileException & { stderr?: string };
    if (code === 1) return "";
    const reason = killed ? "it took over 3 seconds" : stderr?.trim() || message;
    throw new Error(`\`git ${args.join(" ")}\` failed in ${dir}: ${reason}`, { cause: error });
  }
}

export async function prepare({ repo, remote, branch, commit, force }: Push, signal: AbortSignal): Promise<Prepared> {
  const from = await realpath(expand(repo));
  const place = await read(signal, from, "rev-parse", "--is-inside-work-tree", "--absolute-git-dir");
  const [inside, gitdir] = place.split("\n");
  const dir = await realpath(inside === "true" ? await read(signal, from, "rev-parse", "--show-toplevel") : gitdir);
  const common = await realpath(path.resolve(dir, await read(signal, dir, "rev-parse", "--git-common-dir")));
  for (const [label, value, safe] of [
    ["repo path", dir, plain.path],
    ["remote", remote, plain.name],
    ["branch", branch, plain.name],
  ] as const)
    if (!safe.test(value))
      throw new Error(
        `The ${label} ${JSON.stringify(value)} cannot go into a shell command. Use only letters, digits and _ . / @ + -${label === "repo path" ? "" : ", starting with a letter, digit or _"}.`,
      );
  if (!(await read(signal, dir, "remote")).split("\n").includes(remote))
    throw new Error(`${dir} has no remote named ${remote}. Name one that \`git remote\` lists.`);
  if (branch.startsWith("refs/")) throw new Error(`Give the branch ${branch} without refs/heads/.`);
  if (!(await read(signal, dir, "check-ref-format", "--branch", branch)))
    throw new Error(`${branch} is not a valid branch name.`);
  if (!(await read(signal, dir, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`)))
    throw new Error(`${dir} has no commit ${commit}.`);
  const ref = `refs/heads/${branch}`;
  const target = `${common} ${remote} ${branch}`;
  if (!force) return { target, command: `git -C ${dir} push ${remote} ${commit}:${ref}` };
  const tracking = `refs/remotes/${remote}/${branch}`;
  const old = await read(signal, dir, "rev-parse", "--verify", "--quiet", tracking);
  if (!old)
    throw new Error(
      `${dir} has no ${tracking}, so this force push cannot name the commit it replaces. Run \`git -C ${dir} fetch ${remote} +${ref}:${tracking}\`, then offer it again.`,
    );
  return { target, command: `git -C ${dir} push --force-with-lease=${ref}:${old} ${remote} ${commit}:${ref}` };
}

export function approve(sessionID: string, { command, target }: Prepared) {
  for (const [key, grant] of grants) if (expired(grant)) grants.delete(key);
  grants.set(keyed(sessionID, target), { sessionID, command, time: Date.now() });
  return `Run this exact command alone in the foreground with OpenCode's own \`shell\` (\`mcp_opencode_shell\` on Gemini): \`${command}\`. Leave out \`workdir\`; set a \`timeout\` that covers its push hooks. If it fails, you can run it again unchanged. The approval ends when the push succeeds, when its result is unknown (interrupted, or moved to the background), when you offer another push to the same branch, or after 24 hours.`;
}

export function end(sessionID: string, pushes: readonly (Prepared | undefined)[] = []) {
  for (const push of pushes) if (push) grants.delete(keyed(sessionID, push.target));
}

function misfit(input: unknown) {
  const { background = false, persistent = false, workdir, timeout = 0 } = input as Record<string, unknown>;
  if (background !== false) return "background";
  if (persistent !== false) return "persistent";
  if (workdir !== undefined) return "workdir";
  return typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout >= 0 ? undefined : "timeout";
}

export function claim(call: Attempt & { tool: string; codemode?: boolean }): { problem?: string } | undefined {
  if (call.tool !== "shell" || call.codemode || !owners.has(call.agent)) return undefined;
  const command = text(call.input, "command");
  const grant = grants.values().find((held) => held.sessionID === call.sessionID && held.command === command);
  if (!grant || grant.call || expired(grant)) return undefined;
  const drop = misfit(call.input);
  if (drop)
    return {
      problem: `the user approved this push, but it cannot run with this \`${drop}\`; drop \`${drop}\` and run the same command again; the approval still stands`,
    };
  grant.call = called(call);
  return {};
}

export function settle(call: Completion) {
  const [key, grant] = grants.entries().find(([, held]) => held.call === called(call)) ?? [];
  if (!key || !grant) return;
  const meta = call.status === "completed" ? call.result.metadata : undefined;
  const failed =
    meta?.status === "completed" &&
    !(meta.signal || meta.timeout || meta.killed) &&
    typeof meta.exit === "number" &&
    meta.exit > 0 &&
    meta.exit <= 128;
  if (failed) grant.call = undefined;
  else grants.delete(key);
}
