import { Record as Records } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Ref } from "../lanes/pick.ts";
import { current as defaults, resolved, settled } from "../sessions/choices.ts";
import { picks } from "../sessions/picks.ts";
import { type Assignment, kind, type Role, roles, scopeNote } from "../sessions/roles.ts";

export const dir = path.resolve(import.meta.dirname, "..", "..", "collab");

export const slot = "<collab-model-slot/>";

const agent = "collab";
const header = "Instructions from: ";
const folder = "collab/";
const tag = header + folder;
const modelLabel = /^collab\/[^/\\\p{Cc}]+\.md$/u;
const skipped = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
const roleHeader = "Collab role: ";
const roleFiles: Record<Role, string> = {
  owner: "collab/roles/owner.md",
  coordinator: "collab/roles/coordinator.md",
  task: "collab/roles/contributor.md",
  ongoing: "collab/roles/maintainer.md",
};
const byLabel = new Map(Records.toEntries(roleFiles).map(([role, label]) => [label, roles[role]]));

export type Rule = { label: string; path: string; text: string };

export function isCollab(agentID: string | undefined) {
  return agentID === agent;
}

export function isLabel(value: string) {
  return modelLabel.test(value) || byLabel.has(value);
}

export function sentRole(label: string) {
  return byLabel.get(label);
}

export function roleEntry(assignment: Assignment, root = dir, current?: Ref) {
  const role = kind(assignment);
  const label = roleFiles[role];
  const text = read(path.join(root, label.slice(folder.length)))?.trim();
  if (!text) return;
  const assigned = assignment.role === "contributor" ? `Your role: ${roles[role].label}. ` : "";
  const choice = defaults();
  const target = choice && resolved(choice, { id: assignment.root, metadata: { sessionRole: assignment } });
  const source =
    target?.source === "pin" ? "User pin" : target?.source === "temporary" ? "Temporary choice" : "Role default";
  const status =
    !current || !target ? "" : settled(current, target.model) ? " In use." : " Current model or effort differs.";
  const name = picks.find(({ modelID }) => modelID === target?.model.id)?.label ?? target?.model.providerID;
  const model = target
    ? `\n${source}: ${name} (${target.model.id}, ${target.model.variant ?? "default"} effort).${status}`
    : "";
  return { label, text: `${roleHeader}${label}\n${assigned}${scopeNote(assignment)}${model}\n\n${text}` };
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
  const entry = system.find((part) => part.text?.startsWith(roleHeader));
  const label = entry?.text?.slice(roleHeader.length).split("\n", 1)[0];
  if (label && byLabel.has(label)) found.push(label);
  return found;
}

export function file(label: string, root = dir) {
  return isLabel(label) ? path.join(root, label.slice(folder.length)) : undefined;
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
