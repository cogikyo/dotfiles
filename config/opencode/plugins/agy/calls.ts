import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { within } from "../guard/paths.ts";
import type { Landing } from "../guard/policy.ts";
import { review } from "../guard/review.ts";
import { launches, literalPath, opaque, quote, redirection, streamed, unseen, type Launch } from "../guard/shell.ts";
import { rewrites } from "./cli.ts";
import type { Owner } from "./gate.ts";
import { landing } from "./prompt.ts";

export type Call = {
  toolCallId: string;
  name?: string;
  kind?: string;
  title?: string;
  rawInput?: unknown;
};

export type Need = { action: string; resources: string[]; save: string[] };

export type Plan =
  | { refuse: string }
  | { tool?: string; input: Record<string, unknown>; given?: Record<string, unknown> };

export type Checked = {
  input: Record<string, unknown>;
  merges: Landing[];
  push?: string;
  overwrite?: Record<string, unknown>;
};

type Lane = Owner & { session: string };

type Place = { directory: string; root: string | undefined };

const tools: Record<string, (input: Record<string, unknown>, owner: Lane) => Plan> = {
  read_file: (input, owner) => file("read", input, owner.directory),
  write_file: (input, owner) => file("write", input, owner.directory),
  edit_file: (input, owner) => file("edit", input, owner.directory),
  run_command: (input, owner) => shell(input, owner.directory),
  manage_task: task,
  search_web: (input) => ({ tool: "websearch", input: { query: input.query } }),
};

const actions = new Set(["list", "status", "kill"]);

const prefix = "mcp_opencode_";

export function bridged(name: unknown) {
  return typeof name === "string" && name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
}

export function refusal(name: unknown) {
  if (typeof name === "string" && (name in tools || bridged(name))) return undefined;
  return `\`${String(name)}\` is not available in this OpenCode session; use ${Object.keys(tools)
    .map((tool) => `\`${tool}\``)
    .join(", ")} or a \`${prefix}*\` tool`;
}

export function plan(call: Call, owner: Lane): Plan {
  if (call.toolCallId.startsWith("interaction_"))
    return {
      refuse:
        "OpenCode cannot show this form. For ordinary questions use `mcp_opencode_questions` when listed, otherwise ask in your reply if permitted.",
    };
  const reason = refusal(call.name);
  if (reason) return { refuse: reason };
  const input = object(call.rawInput) ? call.rawInput : {};
  if (bridged(call.name)) return { input };
  const steps = tools[call.name!](input, owner);
  return "refuse" in steps ? steps : { ...steps, given: input };
}

export function needs(tool: string | undefined, input: Record<string, unknown>, owner: Owner): Need[] {
  const place = { directory: owner.directory, root: project(owner.directory) };
  if (tool === "shell") return commands(String(input.command), String(input.workdir), place);
  if (tool === "websearch") return [{ action: "websearch", resources: [String(input.query)], save: ["*"] }];
  if (tool === "read" || tool === "write" || tool === "edit") return access(tool, String(input.path), place);
  return [];
}

export async function check(
  steps: Exclude<Plan, { refuse: string }>,
  owner: Lane,
): Promise<{ refuse: string } | Checked> {
  if (!steps.tool) return { input: steps.input, merges: [] };
  const result = await review({
    tool: steps.tool,
    input: steps.input,
    agent: owner.agent,
    directory: owner.directory,
  }).catch((error: unknown) => ({ problem: `the guard could not check this call: ${String(error)}` }));
  if ("problem" in result) return { refuse: result.problem };
  const merges = result.merges ?? [];
  if (merges.some(({ publish }) => publish)) return { refuse: landing };
  const input = { ...steps.input, ...result.input };
  const overwrite = result.input && steps.given && rewritten(steps.tool, steps.given, input, owner.directory);
  return { input, merges, push: result.push, overwrite: overwrite || undefined };
}

export function mark(id: string, overwrite: Record<string, unknown>) {
  mkdirSync(rewrites, { recursive: true });
  writeFileSync(path.join(rewrites, id), JSON.stringify(overwrite));
}

export async function wrapped(id: string, overwrite: Record<string, unknown> | undefined) {
  if (!/^[\w-]+$/.test(id)) return "missing";
  const marker = path.join(rewrites, id);
  const marked = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? undefined : null,
  );
  await rm(marker, { force: true });
  if (marked === undefined) return overwrite ? "missing" : "applied";
  return overwrite && marked === JSON.stringify(overwrite) ? "applied" : "differs";
}

function rewritten(
  tool: string,
  given: Record<string, unknown>,
  input: Record<string, unknown>,
  directory: string,
): Record<string, unknown> | undefined {
  if (tool === "shell") {
    const line = commandLine(String(input.command), String(input.workdir), directory);
    return line === given.CommandLine ? undefined : { CommandLine: line };
  }
  if (tool === "read" && input.path !== given.Path) return { Path: input.path };
  return undefined;
}

function commandLine(command: string, workdir: string, directory: string) {
  return workdir === directory ? command : `cd -- ${quote(workdir)} && ${command}`;
}

function task(input: Record<string, unknown>): Plan {
  if (actions.has(String(input.Action))) return { input };
  return {
    refuse: `\`manage_task\` supports only ${[...actions].map((action) => `\`${action}\``).join(", ")} in this OpenCode session`,
  };
}

function file(tool: "read" | "write" | "edit", input: Record<string, unknown>, directory: string): Plan {
  if (typeof input.Path !== "string" || !input.Path) return { refuse: "the request names no Path" };
  const absolute = path.resolve(directory, input.Path);
  if (tool === "read") return { tool, input: { path: absolute } };
  if (tool === "write") return { tool, input: { path: absolute, content: input.Content } };
  return { tool, input: { path: absolute, oldString: input.Target, newString: input.Replacement } };
}

function shell(input: Record<string, unknown>, directory: string): Plan {
  const command = input.CommandLine;
  if (typeof command !== "string" || !command.trim()) return { refuse: "the command line is missing" };
  if (input.Cwd !== undefined && input.Cwd !== directory)
    return { refuse: `run_command runs only in ${directory}; omit Cwd and start CommandLine with \`cd <dir> &&\`` };
  return { tool: "shell", input: { command, workdir: directory } };
}

function access(tool: "read" | "write" | "edit", absolute: string, place: Place): Need[] {
  const inside = internal(absolute, place);
  const list: Need[] = inside ? [] : [external(absolute, tool === "read" ? undefined : "file")];
  const resource = inside ? path.relative(place.directory, absolute) || "." : absolute;
  list.push({ action: tool === "read" ? "read" : "edit", resources: [resource], save: ["*"] });
  return list;
}

function commands(line: string, workdir: string, place: Place): Need[] {
  const runs = launches(line, workdir);
  const hidden = runs.some((run) => run.command === opaque || run.command === streamed || run.command === unseen);
  const ambiguous = runs.some((run) => run.guess !== undefined);
  const shown = runs
    .filter((run) => run.command !== opaque && run.command !== streamed && run.command !== unseen)
    .filter((run) => run.command[0] !== redirection)
    .map((run) => run.command.join(" ").trim())
    .filter(Boolean);
  const resources = [...new Set(hidden || ambiguous || shown.length === 0 ? [...shown, line] : shown)];
  const dirs = new Set([workdir, ...runs.flatMap((run) => [run.dir, destination(run)].filter(defined))]);
  const list = [...dirs].filter((dir) => !internal(dir, place)).map((dir) => external(dir, "directory"));
  list.push({ action: "shell", resources, save: resources });
  return list;
}

function destination({ command, dir }: Launch) {
  const [name, ...args] = command;
  if (name !== "cd" && name !== "pushd") return undefined;
  const operands = args.filter((arg) => arg !== "--" && !/^-[A-Za-z@]+$/u.test(arg));
  if (operands.length > 1 || operands.some((arg) => /^[-+]/u.test(arg))) return undefined;
  const target = operands[0] ?? (name === "cd" ? "~" : undefined);
  return target === undefined ? undefined : literalPath(target, dir);
}

function defined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function internal(absolute: string, place: Place) {
  if (within(absolute, place.directory)) return true;
  return place.root !== undefined && place.root !== path.parse(place.root).root && within(absolute, place.root);
}

function external(absolute: string, kind: "file" | "directory" | undefined): Need {
  const type = kind ?? (statSync(absolute, { throwIfNoEntry: false })?.isDirectory() ? "directory" : "file");
  const directory = type === "directory" ? absolute : path.dirname(absolute);
  return {
    action: "external_directory",
    resources: [path.join(directory, "*")],
    save: [path.join(project(directory) ?? directory, "*")],
  };
}

function project(directory: string) {
  for (let current = directory; ; current = path.dirname(current)) {
    if ([".git", ".hg"].some((marker) => existsSync(path.join(current, marker)))) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
