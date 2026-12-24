import type { Plugin } from "@opencode/plugin/tui";
import { Schema } from "effect";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { isCollab, loaded } from "../collab/rules.ts";

export const configRoot = path.resolve(import.meta.dirname, "..", "..");

const rootFiles = ["AGENTS.md", "collab/COLLAB.md", "collab/ROUTING.md"];
const temporary = ["/tmp/", "/var/tmp/", `${tmpdir()}/`];
const maxLabel = 36;

type Session = NonNullable<ReturnType<Plugin.Context["data"]["session"]["get"]>>;
type Model = { id: string };
type Turn = { type: string; model?: Model };
type Agent = { id: string; mode?: string; hidden?: boolean; model?: Model };
type Owner = { agent?: string; parentID?: string; model?: Model };

export type Kind = "readme" | "agents" | "agent" | "skill" | "command" | "partial" | "markdown";

export function isMarkdown(value: string) {
  return /\.(md|mdx|markdown)$/i.test(value.split(/[?#]/, 1)[0]);
}

export function kindOf(filePath: string): Kind {
  const normalized = path.normalize(filePath);
  const leaf = path.basename(normalized).toLowerCase();
  if (leaf === "readme.md") return "readme";
  if (leaf === "agents.md" || isRootFile(normalized)) return "agents";
  if (leaf === "skill.md") return "skill";
  if (segmentsAfter(normalized, "agents", "agent")) return "agent";
  if (segmentsAfter(normalized, "commands", "command")) return "command";
  if (/^[A-Z][A-Z0-9_-]*\.md$/.test(path.basename(normalized))) return "partial";
  return "markdown";
}

const identities = new Map<string, string>();

export function identity(filePath: string) {
  if (filePath.startsWith("skill://")) return filePath;
  const normalized = path.normalize(filePath);
  const cached = identities.get(normalized);
  if (cached) return cached;
  let resolved = normalized;
  try {
    resolved = realpathSync.native(normalized);
  } catch {
    return normalized;
  }
  identities.set(normalized, resolved);
  return resolved;
}

export function isGlobal(filePath: string) {
  const file = identity(filePath);
  const root = identity(configRoot);
  return file === root || file.startsWith(root + path.sep);
}

export function isBuiltin(filePath: string) {
  return filePath.startsWith("skill://") || path.dirname(path.normalize(filePath)) === "/builtin";
}

export function isTemporary(file: string, resolved = identity(file)) {
  return temporary.some((root) => file.startsWith(root) || resolved.startsWith(root));
}

function ancestors(start: string, canonical?: string) {
  const home = homedir();
  const underHome = start === home || start.startsWith(home + path.sep);
  const nested: string[] = [];
  let root: string | undefined;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (!root && (dir === canonical || existsSync(path.join(dir, ".git")) || existsSync(path.join(dir, ".hg"))))
      root = dir;
    const file = path.join(dir, "AGENTS.md");
    if (existsSync(file) && !isTemporary(file)) nested.push(file);
    if (dir === (underHome ? home : (root ?? canonical ?? start)) || dir === path.dirname(dir)) break;
  }
  return { root: root ?? start, nested };
}

export function instructions(context: Plugin.Context, session: Session) {
  const project = context.data.project.get(session.projectID);
  const { root, nested } = ancestors(session.location.directory, project?.canonical);
  const agents = context.data.location.agent.list(session.location) ?? [];
  const agent = agentOf(session, agents)?.id;
  const file = path.join(root, "AGENTS.md");
  const soul = path.join(configRoot, "AGENTS.md");
  const prompt = (name: string) => {
    const target = path.join(configRoot, name);
    return isCollab(agent) && existsSync(target) ? target : undefined;
  };
  const name = project?.name || path.basename(project?.canonical ?? "") || path.basename(root);
  return {
    agents,
    agent,
    nested,
    name,
    links: {
      soul,
      collab: prompt("collab/COLLAB.md"),
      routing: prompt("collab/ROUTING.md"),
      project: nested.includes(file) && identity(file) !== identity(soul) ? file : undefined,
    },
  };
}

const Usage = Schema.Struct({
  window: Schema.Struct({ measured: Schema.Number }),
  prompt: Schema.Struct({ system: Schema.Array(Schema.Struct({ source: Schema.String, label: Schema.String })) }),
});

export async function contextUsage(context: Plugin.Context, sessionID: string, includeText = false): Promise<unknown> {
  const api = context.client.experimental.session;
  if (!("contextUsage" in api) || typeof api.contextUsage !== "function") return undefined;
  return api.contextUsage({ sessionID, topItems: 1, includeText });
}

export async function indexed(context: Plugin.Context, sessionID: string, file: string) {
  try {
    const usage = await contextUsage(context, sessionID);
    if (!Schema.is(Usage)(usage) || !usage.window.measured) return false;
    return usage.prompt.system.some(
      (part) =>
        (part.source === "core/instructions" || part.source === "core/cwd-instructions") &&
        identity(part.label) === identity(file),
    );
  } catch {
    return false;
  }
}

export function isConfigAgents(filePath: string) {
  if (isRootFile(filePath)) return true;
  return path.basename(filePath).toLowerCase() === "agents.md" && isGlobal(filePath);
}

export function isSubagent(filePath: string) {
  return (segmentsAfter(filePath, "agents", "agent")?.length ?? 0) > 1;
}

export function agentOf(session: Owner, agents: readonly Agent[]): Agent | undefined {
  if (session.agent) return agents.find((agent) => agent.id === session.agent) ?? { id: session.agent };
  if (session.parentID) return undefined;
  const [first] = agents;
  return first && first.mode !== "subagent" && !first.hidden ? first : undefined;
}

export function preview(session: Owner, agents: readonly Agent[], turns: readonly Turn[], root?: string) {
  const agent = agentOf(session, agents);
  const reply = turns.findLast((turn) => turn.type === "assistant")?.model;
  return loaded(agent?.id, (session.model ?? agent?.model ?? reply)?.id, root);
}

export function label(roots: readonly string[], filePath: string, kind: Kind) {
  return compact(rawLabel(roots, filePath, kind));
}

function rawLabel(roots: readonly string[], filePath: string, kind: Kind) {
  if (kind === "agent") return agentLabel(filePath);
  if (kind === "skill") return ownedLabel(roots, filePath, skillName(filePath), "skills", "skill");
  if (kind === "command") return ownedLabel(roots, filePath, commandName(filePath), "commands", "command");
  const relative = relativePath(roots, filePath);
  if (kind === "readme" || kind === "agents") {
    if (kind === "agents" && isConfigAgents(filePath)) return configLabel(filePath);
    const dir = path.dirname(relative);
    if (dir !== ".") return dir;
    const owner = path.dirname(path.normalize(filePath));
    const start = roots[0] && path.normalize(roots[0]);
    return start && owner !== start && within([owner], start) !== undefined
      ? `${path.basename(owner)} (parent)`
      : rootName(roots, filePath);
  }
  return stripExtension(relative);
}

function isRootFile(filePath: string) {
  const id = identity(filePath);
  return rootFiles.some((file) => id === identity(path.join(configRoot, file)));
}

function segmentsAfter(filePath: string, ...names: string[]) {
  const parts = path.normalize(filePath).split(path.sep).filter(Boolean);
  const index = parts.findIndex((part) => names.includes(part));
  if (index === -1) return undefined;
  const rest = parts.slice(index + 1);
  if (rest.length === 0 || !isMarkdown(rest.at(-1) ?? "")) return undefined;
  return rest;
}

function title(value: string) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function stripExtension(value: string) {
  return value.replace(/\.(md|mdx|markdown)$/i, "");
}

function configLabel(filePath: string) {
  const leaf = path.basename(filePath);
  if (leaf.toLowerCase() === "agents.md") return "OpenCode";
  return title(stripExtension(leaf).toLowerCase());
}

function agentLabel(filePath: string) {
  const rest = segmentsAfter(filePath, "agents", "agent");
  if (!rest) return stripExtension(path.basename(filePath));
  return stripExtension(rest.join("/")).split("/").map(title).join("/");
}

function skillName(filePath: string) {
  const parent = path.basename(path.dirname(filePath));
  if (!parent || parent === "." || parent === "skills" || parent === "skill") return "Skill";
  return parent.split("-").map(title).join("-");
}

function commandName(filePath: string) {
  const rest = segmentsAfter(filePath, "commands", "command");
  if (!rest) return "Command";
  return stripExtension(rest.join("/"))
    .split("/")
    .map((segment) => segment.split("-").map(title).join("-"))
    .join("/");
}

function ownedLabel(roots: readonly string[], filePath: string, name: string, ...dirs: string[]) {
  if (isGlobal(filePath)) return name;
  const parts = path.normalize(filePath).split(path.sep).filter(Boolean);
  let index = parts.findLastIndex((part) => dirs.includes(part)) - 1;
  if (parts[index] === ".opencode" || parts[index] === "opencode") index -= 1;
  const owner = index >= 0 ? parts[index].replace(/^\./, "") : "";
  return `${owner || rootName(roots, filePath)}/${name}`;
}

function rootName(roots: readonly string[], filePath: string) {
  const root = roots[0] || path.dirname(filePath);
  return path.basename(root) || path.basename(path.dirname(filePath)) || path.basename(filePath);
}

function relativePath(roots: readonly string[], filePath: string) {
  const normalized = path.normalize(filePath);
  const resolved = path.isAbsolute(normalized) || !roots[0] ? normalized : path.join(roots[0], normalized);
  const home = process.env.HOME ? path.normalize(process.env.HOME) : "";
  const relative = within(roots, resolved) ?? within([home], resolved) ?? resolved;
  const parts = relative.split(path.sep).filter(Boolean);
  const worktree = parts.lastIndexOf(".worktrees");
  if (worktree !== -1 && parts.length > worktree + 1) parts.splice(worktree, 2);
  if (parts[0] && roots.some((root) => path.basename(root) === parts[0])) parts.shift();
  return parts.join(path.sep) || relative;
}

function within(roots: readonly string[], resolved: string) {
  let best: string | undefined;
  let length = -1;
  for (const root of roots) {
    if (!root || root === path.parse(root).root) continue;
    const candidate = path.relative(root, resolved);
    if (candidate === ".." || candidate.startsWith(`..${path.sep}`) || path.isAbsolute(candidate)) continue;
    if (root.length < length) continue;
    length = root.length;
    best = candidate;
  }
  return best;
}

function compact(value: string) {
  const parts = value.split(path.sep).filter(Boolean);
  if (parts.length <= 2) return value.length <= maxLabel ? value : `${value.slice(0, maxLabel - 3)}...`;
  const leaf = parts.at(-1) ?? value;
  const parent = parts.at(-2) ?? "";
  if (leaf.length >= maxLabel) return shortenFile(leaf);
  const joined = `${parent}/${leaf}`;
  if (joined.length <= maxLabel) return joined.length + 4 <= maxLabel ? `.../${joined}` : joined;
  const marked = maxLabel - leaf.length - 5;
  if (marked > 0) return `.../${middle(parent, marked)}/${leaf}`;
  const bare = maxLabel - leaf.length - 1;
  return bare > 0 ? `${middle(parent, bare)}/${leaf}` : leaf;
}

function shortenFile(value: string) {
  if (value.length <= maxLabel) return value;
  const ext = path.extname(value);
  if (ext.length > 1 && maxLabel > ext.length) return `${value.slice(0, Math.min(3, maxLabel - ext.length))}${ext}`;
  return middle(value, maxLabel);
}

function middle(value: string, max: number) {
  if (value.length <= max) return value;
  if (max <= 3) return ".".repeat(max);
  return `${value.slice(0, Math.ceil((max - 3) / 2))}...${value.slice(value.length - Math.floor((max - 3) / 2))}`;
}
