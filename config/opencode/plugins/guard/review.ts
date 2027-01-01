import { statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { commitRejection } from "./commit.ts";
import { relocated } from "./dirs.ts";
import { posting, scripted } from "./forge.ts";
import { legible } from "./legible.ts";
import { confine, expand, home, located, screen, within } from "./paths.ts";
import {
  childAgent,
  confinedReads,
  createCopy,
  usesCleanup,
  credential,
  inspect,
  type Landing,
  redeemReason,
  redeems,
  shellDenied,
} from "./policy.ts";
import { enter, launches } from "./shell.ts";

const files: Record<string, { key: string; recursive: boolean; required: boolean }> = {
  read: { key: "path", recursive: false, required: true },
  grep: { key: "path", recursive: true, required: false },
  glob: { key: "path", recursive: true, required: false },
  diagram: { key: "file", recursive: false, required: true },
};

export type Call = { tool: string; input: unknown; agent: string | undefined; directory: string };

export type Review =
  | { problem: string; raise?: string[] }
  | {
      input?: Record<string, unknown>;
      push?: string;
      merges?: Landing[];
    };

export function text(input: unknown, key: string) {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function given(call: Call, key: string) {
  const value = text(call.input, key);
  return call.tool === "glob" && (value === "undefined" || value === "null") ? undefined : value;
}

function resolve(directory: string, target: string | undefined) {
  const expanded = expand(target ?? ".");
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(directory, expanded);
}

async function confined(call: Call): Promise<Review> {
  const file = files[call.tool];
  if (typeof call.input !== "object" || call.input === null) return {};
  const target = given(call, file.key);
  if (target === undefined && file.required) return {};
  try {
    return { input: { [file.key]: await confine(target ?? ".", call.directory, file.recursive) } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const missing = code === "ENOENT" || code === "ENOTDIR";
    return {
      problem: missing
        ? `${call.tool} cannot use ${target ?? call.directory}: no such file or directory`
        : `${call.tool} cannot use ${target ?? call.directory}: ${(error as Error).message}`,
    };
  }
}

export async function review(call: Call): Promise<Review> {
  const stray = relocated(call.tool, call.input);
  if (stray) return { problem: stray };
  if (call.tool === "execute" && redeems(text(call.input, "code") ?? "")) return { problem: redeemReason };
  const post = call.tool === "execute" && scripted(text(call.input, "code") ?? "");
  if (post) return { problem: post };
  if (call.tool === "run" || call.tool === "terminal") {
    const { command, commands = command } = call.input as { command?: unknown; commands?: unknown };
    for (const line of [commands].flat()) {
      const problem = typeof line === "string" && posting(line, launches(line, undefined, {}, false));
      if (problem) return { problem };
    }
  }
  if (call.tool === "opencode_worktree_create" && usesCleanup(call.directory)) return { problem: createCopy };
  if (call.tool === "opencode_worktree_remove") {
    if (childAgent(call.agent))
      return { problem: "child agents cannot remove worktrees; return worktree cleanup to Collab" };
    if (usesCleanup(resolve(call.directory, text(call.input, "directory"))))
      return { problem: "Use `cleanup` as top-level Collab for checked local worktree removal." };
  }
  if (call.tool === "shell" && shellDenied(call.agent)) {
    return { problem: `\`${call.agent}\` cannot run shell commands` };
  }
  if (confinedReads(call.agent) && call.tool in files) return confined(call);
  if (["read", "grep", "write", "edit"].includes(call.tool)) {
    const target = text(call.input, "path");
    if (target) {
      const lexical = resolve(call.directory, target);
      let real: string;
      try {
        real = located(lexical);
      } catch {
        return { problem: `${call.tool} cannot use ${target}: the guard cannot resolve its real path` };
      }
      const reason = credential(lexical) ?? credential(real);
      if (reason) return { problem: `${call.tool} cannot use ${target}: ${reason}` };
    }
  }
  if (call.tool === "grep" || call.tool === "glob") {
    const root = path.resolve(resolve(call.directory, given(call, "path")));
    const real = await realpath(root).catch(() => root);
    if ([root, real].some((form) => within(home, form)))
      return { problem: `${call.tool} from ${root} would search the home directory; use a narrower path` };
    if (screen()(root)) return { problem: `${call.tool} cannot search ${root}: it is hidden from agents` };
    return {};
  }
  if (call.tool !== "shell") return {};
  const requested = text(call.input, "command");
  if (!requested) return {};
  const base = resolve(call.directory, text(call.input, "workdir"));
  const { source: command, dir: cwd } = enter(requested, base);
  const input: Record<string, unknown> = {};
  if (command !== requested) {
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { problem: `cd: ${cwd} is not a directory` };
    Object.assign(input, { command, workdir: cwd });
  }
  const { problems, soft, commits, push, merges } = inspect(command, call.agent, cwd);
  if (commits.includes(undefined)) {
    problems.push("the guard can't tell which repo this commit runs in; set `workdir` to the repo");
  } else {
    for (const repo of new Set(commits)) {
      const rejection = await commitRejection(command, repo ?? cwd);
      if (!rejection) continue;
      problems.push(rejection);
      break;
    }
  }
  if (problems.length === 0) return { input: Object.keys(input).length > 0 ? input : undefined, push, merges };
  const lines = problems.map((problem) => soft.get(problem));
  const raise = lines.every((line) => line !== undefined) && legible(requested) ? lines : undefined;
  if (problems.length === 1) return { problem: problems[0], raise };
  const list = problems.map((problem) => `- ${problem.replaceAll("\n", "\n  ")}`).join("\n");
  return { problem: `the guard rejected this command for ${problems.length} reasons:\n${list}`, raise };
}
