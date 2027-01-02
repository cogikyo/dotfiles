import { Schema } from "effect";
import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { confine, expand, located, tilde, within } from "../guard/paths.ts";
import { attended, personal, plain, sensitive } from "../guard/policy.ts";
import { locate } from "../guard/push.ts";
import { env, exec } from "../guard/release.ts";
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

async function readable(dir: string) {
  if ((await confine(dir, "/", false)) !== dir) throw new Error("Checkout changed");
  const file = path.join(dir, "AGENTS.md");
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return true;
  if (!info.isFile()) return false;
  if ((await confine(file, "/", false)) !== file) throw new Error("AGENTS.md changed");
  return !sensitive(readFileSync(file, "utf8"));
}

const run = promisify(execFile);
const discovery = Schema.is(
  Schema.Struct({
    code: Schema.Literal(128),
    killed: Schema.Literal(false),
    signal: Schema.Null,
    stdout: Schema.Literal(""),
    stderr: Schema.String,
  }),
);

function orphan(file: string, stderr: string) {
  const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(readFileSync(file, "utf8"))?.[1];
  if (!pointer) return false;
  const target = path.resolve(path.dirname(file), pointer);
  const missing =
    stderr === `fatal: gitfile does not point to a valid repository: ${file}\n` ||
    stderr === `fatal: not a git repository: ${target}\n` ||
    stderr === `fatal: not a git repository: ${pointer}\n`;
  return missing && !lstatSync(target, { throwIfNoEntry: false });
}

function outside(dir: string, stderr: string) {
  const boundary =
    /^fatal: not a git repository \(or any parent up to mount point (\/[^\n]*)\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.\n$/u.exec(
      stderr,
    )?.[1];
  const absent =
    stderr === "fatal: not a git repository (or any of the parent directories): .git\n" ||
    (!!boundary && within(dir, boundary));
  for (let current = dir; ; current = path.dirname(current)) {
    const file = path.join(current, ".git");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info) return !absent && info.isFile() && orphan(file, stderr);
    if (current === boundary || current === path.dirname(current)) return absent;
  }
}

const revision = (dir: string) => [
  "-C",
  dir,
  "rev-parse",
  "--path-format=absolute",
  "--show-toplevel",
  "--git-dir",
  "--git-common-dir",
];
const ordinary = { personal, exec: (signal: AbortSignal, dir: string) => exec(signal, ...revision(dir)) };
const checked = {
  personal: readable,
  async exec(signal: AbortSignal, dir: string) {
    try {
      return await run("git", revision(dir), { signal, timeout: 3000, env: { ...env, LC_ALL: "C" } });
    } catch (error) {
      if (discovery(error) && outside(dir, error.stderr)) return;
      throw error;
    }
  },
};

async function area(
  dir: string,
  signal: AbortSignal,
  check: typeof ordinary | typeof checked,
): Promise<Space | undefined> {
  const roots = attended.map(located);
  const work = (name: string) => roots.some((root) => within(name, root));
  if (work(dir) && (await stat(dir)).isDirectory()) return "work";
  const result = await check.exec(signal, dir);
  if (!result) return;
  const parts = result.stdout.trimEnd().split("\n");
  if (parts.length !== 3 || !parts.every(path.isAbsolute)) throw new Error("Unknown checkout");
  const [top, git, common] = await Promise.all(parts.map((part) => realpath(part)));
  if (!within(dir, top)) throw new Error("Redirected checkout");
  if ([top, git, common].some(work)) return "work";
  const main = path.dirname(common);
  if (path.basename(common) === ".git" && (await check.personal(top)) && (top === main || (await check.personal(main))))
    return "personal";
}

async function checkout(directory: string, signal: AbortSignal) {
  const source = expand(directory);
  if (!path.isAbsolute(source)) throw new Error("Expected an absolute directory");
  const dir = await confine(directory, "/", false);
  if (dir !== (await realpath(source))) throw new Error("Ambiguous checkout path");
  return { dir, space: await area(dir, signal, ordinary) };
}

export async function checkedSpace(directory: string, signal: AbortSignal) {
  const dir = await confine(directory, "/", false);
  const before = await stat(dir);
  if (!before.isDirectory()) return;
  const space = await area(dir, signal, checked);
  const source = expand(directory);
  const after = await stat(source);
  if (before.dev !== after.dev || before.ino !== after.ino || dir !== (await realpath(source)))
    throw new Error("Checkout changed");
  return space;
}

export async function classify(directory: string, signal: AbortSignal): Promise<Space> {
  try {
    const { space } = await checkout(directory, signal);
    if (space) return space;
    throw new Error("Not a personal checkout");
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
