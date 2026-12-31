import { Schema } from "effect";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { confine, expand, located, tilde, within } from "../guard/paths.ts";
import { attended, personal, plain } from "../guard/policy.ts";
import { locate } from "../guard/push.ts";
import { exec } from "../guard/release.ts";
import { Line, Prose } from "../question/rpc.ts";

const secret =
  /:\/\/[^/\s]+@|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\bBearer\s+\S+|(?:password|api[_-]?key|secret|token)["']?\s*[:=]\s*\S|\b(?:ghp_|github_pat_|sk-)[\w-]{24,}/iu;
const clean = Schema.makeFilter((value: string) => !secret.test(value) || "Leave credentials out.");
export const Name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,47}$/u), clean);
export const text = (max: number) => Prose(max).check(clean);
export const line = (max: number) => Line(max).check(clean);
export const Offset = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));
export const single = (value: string) => value.replace(/[\s\u0085]+/gu, " ").trim();
export const quote = (value: string) => `> ${value.replace(/\r\n|[\r\n\u0085\u2028\u2029]/gu, "\n> ")}`;

export const strict = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(schema, { parseOptions: { onExcessProperty: "error" } }));

export function label(title: string | null) {
  return title && !secret.test(title) ? title.slice(0, 160).toWellFormed() : null;
}

export const Space = Schema.Literals(["work", "personal"]);
export type Space = typeof Space.Type;
export const Kind = Schema.Literals(["board", "channel"]);
export const shown = { kind: Kind, label: Schema.String };

export function display(name: string, kind: typeof Kind.Type) {
  const parts = name.split(/[._-]+/u).filter(Boolean);
  return {
    kind,
    label: kind === "channel" ? `#${parts.join("_")}` : parts.map((s) => s[0].toUpperCase() + s.slice(1)).join(" "),
  };
}

function words(name: string) {
  return name
    .split(/[._-]+/u)
    .map((word) =>
      word
        .replace(/ies$/u, "y")
        .replace(/(ch|sh|ss|x|z)es$/u, "$1")
        .replace(/(?<!s)s$/u, ""),
    )
    .toSorted()
    .join("-");
}

function oneEdit(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + Number(a.length >= b.length)) === b.slice(i + Number(b.length >= a.length));
}

const compact = (s: string) => s.replaceAll(/[._-]/gu, "");

export function similar(a: string, b: string) {
  return oneEdit(compact(a), compact(b)) || oneEdit(words(a), words(b));
}

async function checkout(directory: string, signal: AbortSignal): Promise<{ dir: string; space: Space }> {
  const source = expand(directory);
  if (!path.isAbsolute(source)) throw new Error("Expected an absolute directory");
  const dir = await confine(directory, "/", false);
  if (dir !== (await realpath(source))) throw new Error("Ambiguous checkout path");
  const roots = attended.map(located);
  const work = (name: string) => roots.some((root) => within(name, root));
  if (work(dir) && (await stat(dir)).isDirectory()) return { dir, space: "work" };
  const { stdout } = await exec(
    signal,
    "-C",
    dir,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  );
  const parts = stdout.trimEnd().split("\n");
  if (parts.length !== 3 || !parts.every(path.isAbsolute)) throw new Error("Unknown checkout");
  const [top, git, common] = await Promise.all(parts.map((part) => realpath(part)));
  if (!within(dir, top)) throw new Error("Redirected checkout");
  if ([top, git, common].some(work)) return { dir, space: "work" };
  const main = path.dirname(common);
  if (path.basename(common) !== ".git" || !personal(top) || (top !== main && !personal(main)))
    throw new Error("Not a personal checkout");
  return { dir, space: "personal" };
}

export async function classify(directory: string, signal: AbortSignal) {
  try {
    return (await checkout(directory, signal)).space;
  } catch {
    throw new Error("Use a work directory or a personal checkout with a personal main checkout.");
  }
}

const GitName = Schema.String.check(Schema.isPattern(plain.name), Schema.isMaxLength(160), clean);
const fields = {
  repo: Schema.String.check(Schema.isPattern(/^~?\/[\w./@+-]*$/u), Schema.isMaxLength(512), clean),
  remote: GitName,
};
export const Push = Schema.Struct({ ...fields, branch: GitName });
export const Repo = Schema.Struct({ ...fields, branch: Schema.optionalKey(GitName) });
export const Scope = Schema.Struct({ ...Repo.fields, key: Schema.String });
type Scope = typeof Scope.Type;

function identity(endpoint: string) {
  const address = endpoint.includes("://") ? endpoint : endpoint.replace(/^(?:[^/:@]+@)?([^/:]+):\/?/u, "ssh://$1/");
  const url = new URL(address);
  const project = decodeURIComponent(url.pathname)
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "");
  if (!["ssh:", "https:"].includes(url.protocol) || !url.hostname || !project) throw new Error("Unknown push URL");
  return new Bun.CryptoHasher("sha256").update(`${url.hostname}${project}`.toLowerCase()).digest("hex");
}

export async function resolve(
  { repo, remote, branch }: typeof Repo.Type,
  space: Space,
  signal: AbortSignal,
): Promise<Scope> {
  try {
    const place = await checkout(repo, signal);
    if (place.space !== space) throw new Error("Different space");
    const { dir, endpoint } = await locate({ repo: place.dir, remote, branch: branch ?? "all" }, signal);
    return Scope.make({ repo: tilde(dir), remote, ...(branch && { branch }), key: identity(endpoint) });
  } catch {
    throw new Error(
      "Couldn't check the repo. Use a checkout in this space, a named SSH or HTTPS push remote and a short branch name.",
    );
  }
}

export const overlaps = (a: Scope, b: Scope) => a.key === b.key && (!a.branch || !b.branch || a.branch === b.branch);
