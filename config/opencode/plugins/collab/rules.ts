import { Record as Records } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Ref } from "../lanes/pick.ts";
import { type Assignment, defaultModel, kind, onDefault, type Role, roles, scopeNote } from "../sessions/roles.ts";

export const dir = path.resolve(import.meta.dirname, "..", "..", "collab");

export const slot = "<collab-model-slot/>";

const agent = "collab";
const header = "Instructions from: ";
const folder = "collab/";
const tag = header + folder;
const modelLabel = /^collab\/[^/\\\p{Cc}]+\.md$/u;
const skipped = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
const modeHeader = "Collab mode: ";
const contributor = "collab/modes/contributor.md";
const modes: Record<Role, string> = {
  owner: "collab/modes/owner.md",
  coordinator: "collab/modes/coordinator.md",
  task: `${contributor}#task`,
  ongoing: `${contributor}#ongoing`,
};
const byLabel = new Map(Records.toEntries(modes).map(([role, label]) => [label, roles[role]]));

export type Rule = { label: string; path: string; text: string };

export function isCollab(agentID: string | undefined) {
  return agentID === agent;
}

export function isLabel(value: string) {
  return modelLabel.test(value) || byLabel.has(value);
}

export function sentMode(label: string) {
  return byLabel.get(label);
}

export function mode(assignment: Assignment, root = dir, current?: Ref) {
  const role = kind(assignment);
  const label = modes[role];
  const text = read(modeFile(label, root))?.trim();
  if (!text) return;
  const assigned = assignment.role === "contributor" ? `Your role: ${roles[role].label}. ` : "";
  const target = defaultModel(role);
  const { label: name, modelID, variant } = target;
  const status = !current ? "" : onDefault(target, current) ? " In use." : " Current model or effort differs.";
  const model = `Role default: ${name} (${modelID}, ${variant} effort).${status}`;
  return { label, text: `${modeHeader}${label}\n${assigned}${scopeNote(assignment)}\n${model}\n\n${text}` };
}

export function matches(stem: string, modelID: string) {
  return new RegExp(`(?:^|[/.:-])${RegExp.escape(stem.toLowerCase())}(?:[/.:-]|$)`).test(modelID.toLowerCase());
}

export function loaded(agentID: string | undefined, modelID: string | undefined, root = dir): Rule[] {
  if (!isCollab(agentID) || !modelID) return [];
  return files(root)
    .filter((name) => matches(name.slice(0, -".md".length), modelID))
    .flatMap((name) => {
      const where = path.join(root, name);
      const text = read(where)?.trim();
      return text ? [{ label: folder + name, path: where, text }] : [];
    });
}

export function block(rules: readonly Rule[]) {
  if (rules.length === 0) return undefined;
  return rules.map((rule) => `${header}${rule.label}\n${rule.text}`).join("\n\n");
}

export function isBlock(text: string | undefined) {
  return text?.startsWith(tag) ?? false;
}

export function labels(system: readonly { text?: string }[]) {
  const text = system.find((entry) => isBlock(entry.text))?.text ?? "";
  const section = new RegExp(`(?:^|\\n\\n)${RegExp.escape(header)}([^\\n]+)\\n`, "g");
  const found = [...text.matchAll(section)].map(([, label]) => label).filter((label) => modelLabel.test(label));
  const entry = system.find((part) => part.text?.startsWith(modeHeader));
  const label = entry?.text?.slice(modeHeader.length).split("\n", 1)[0];
  if (label && byLabel.has(label)) found.push(label);
  return found;
}

export function file(label: string, root = dir) {
  if (byLabel.has(label)) return modeFile(label, root);
  return modelLabel.test(label) ? path.join(root, label.slice(folder.length)) : undefined;
}

function modeFile(label: string, root: string) {
  return path.join(root, label.slice(folder.length).split("#", 1)[0]);
}

function files(root: string) {
  return (attempt(() => readdirSync(root)) ?? []).filter((name) => modelLabel.test(folder + name)).toSorted();
}

function read(where: string) {
  return attempt(() => readFileSync(where, "utf8"));
}

function attempt<T>(run: () => T) {
  try {
    return run();
  } catch (error) {
    if (error instanceof Error && "code" in error && skipped.has(String(error.code))) return undefined;
    throw error;
  }
}
