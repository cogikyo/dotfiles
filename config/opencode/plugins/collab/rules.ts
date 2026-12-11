import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const dir = path.resolve(import.meta.dirname, "..", "..", "collab");

export const slot = "<collab-model-slot/>";

const agent = "collab";
const header = "Instructions from: ";
const folder = "collab/";
const tag = header + folder;
const valid = /^collab\/[^/\\\p{Cc}]+\.md$/u;
const skipped = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

export type Rule = { label: string; path: string; text: string };

export function isCollab(agentID: string | undefined) {
  return agentID === agent;
}

export function isLabel(value: string) {
  return valid.test(value);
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
  const text = system.find((entry) => isBlock(entry.text))?.text;
  if (text === undefined) return [];
  const section = new RegExp(`(?:^|\\n\\n)${RegExp.escape(header)}([^\\n]+)\\n`, "g");
  return [...text.matchAll(section)].map(([, label]) => label).filter(isLabel);
}

export function file(label: string, root = dir) {
  return isLabel(label) ? path.join(root, label.slice(folder.length)) : undefined;
}

function files(root: string) {
  return (attempt(() => readdirSync(root)) ?? []).filter((name) => isLabel(folder + name)).toSorted();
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
