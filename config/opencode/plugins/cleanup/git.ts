import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { text as streamText } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { located } from "../guard/paths.ts";
import { cleanupRepo, sensitive } from "../guard/policy.ts";

export function check(value: unknown, why: string): asserts value {
  if (!value) throw new Error(why);
}

export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const digest = (value: unknown) => hash(JSON.stringify(value));
export const oid = /^[a-f0-9]{40}$/u;
export const ref = (name: string) => `refs/heads/${name}`;
export const exists = (name: string) => lstatSync(name, { throwIfNoEntry: false }) !== undefined;
export const decode = (b: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
export const text = (file: string) => decode(readFileSync(file));
export const entries = (list: string) => list.split("\0").filter(Boolean);

const env = {
  PATH: "/usr/bin:/bin",
  HOME: process.env.HOME,
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function command(cwd: string, args: string[]) {
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env,
    timeout: 120_000,
    stdio: "pipe",
  });
  child.stderr.resume();
  return child;
}

export async function patchIds(cwd: string, commits: string[]) {
  const patches = new Map<string, string>();
  if (!commits.length) return patches;
  const diff = command(cwd, [
    "diff-tree",
    "--stdin",
    "--root",
    "-p",
    "--full-index",
    "--binary",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-color",
  ]);
  const ids = command(cwd, ["patch-id", "--verbatim"]);
  const [[diffCode], [idCode], lines] = await Promise.all([
    once(diff, "close"),
    once(ids, "close"),
    streamText(ids.stdout),
    pipeline([`${commits.join("\n")}\n`], diff.stdin),
    pipeline(diff.stdout, ids.stdin),
  ]);
  check(diffCode === 0 && idCode === 0, "Could not compare Git patches.");
  for (const line of lines.trimEnd().split("\n")) {
    if (!line) continue;
    const [patch, commit] = line.split(" ");
    check(oid.test(patch) && oid.test(commit) && !patches.has(commit), "Unexpected patch ID.");
    patches.set(commit, patch);
  }
  return patches;
}

export function raw(cwd: string, args: string[], input = "", prepared?: () => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = command(cwd, args);
    const output: Buffer[] = [];
    let size = 0;
    let failed: unknown;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) child.kill();
      else output.push(chunk);
      if (prepared && Buffer.concat(output).toString() === "start: ok\nprepare: ok\n") {
        try {
          prepared();
          child.stdin.end("commit\n");
        } catch (error) {
          failed = error;
          child.stdin.end("abort\n");
        }
      }
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    if (prepared) child.stdin.write(input);
    else child.stdin.end(input);
    child.on("close", (code) => {
      if (failed) return reject(failed);
      if (code !== 0) return reject(Object.assign(new Error(`Check git ${args[0]} in ${cwd}.`), { code }));
      resolve(Buffer.concat(output));
    });
  });
}

export async function invoke(cwd: string, args: string[], input = "") {
  return decode(await raw(cwd, args, input)).replace(/\n$/u, "");
}

export const git = (dir: string, ...args: string[]) => invoke(dir, args);

export function stamp(file: string) {
  const s = lstatSync(file, { bigint: true });
  check(!s.isSymbolicLink() && s.birthtimeNs > 0n && realpathSync(file) === file, `Uncertain identity: ${file}`);
  return `${s.ino}:${s.birthtimeNs}`;
}

export type Target = { repo: string; branch: string; checkout?: string };
const primary = /^(?:main|master|trunk|dev|develop|development|preview)$/iu;
const protectedName = /^(?:HEAD|HEADS|production|prod|staging|stable|release|gh-pages)(?:\/|$)/iu;
const plain = /^[a-zA-Z0-9][\w./-]*$/u;
const folder = /^\/[\w./-]+$/u;

function location(dir: string) {
  check(folder.test(dir) && dir !== "/" && path.resolve(dir) === dir, "Use a canonical absolute checkout path.");
  check(located(dir) === dir && cleanupRepo(dir), "Excluded, sensitive or redirected repository.");
}

export function paths({ repo, branch, checkout }: Target) {
  location(repo);
  stamp(repo);
  stamp(`${repo}/.git`);
  check(
    plain.test(branch) && !primary.test(branch) && !protectedName.test(branch) && !branch.includes(".."),
    "Invalid or protected branch.",
  );
  if (checkout) {
    const parent = path.dirname(checkout);
    check(
      parent === `${repo}/.worktrees` && /^[\w-][\w.-]*$/u.test(path.basename(checkout)),
      "Use repo/.worktrees/name.",
    );
    if (exists(parent)) stamp(parent);
    location(checkout);
  }
}

const blocked =
  /(?:\.lock$|^(?:locked|MERGE_HEAD|REVERT_HEAD|CHERRY_PICK_HEAD|BISECT_START|BISECT_LOG|sequencer|rebase-apply|rebase-merge|config\.worktree|shallow|sharedindex\..*))$/u;
export function quiet(dir: string, prepared = false) {
  const item = readdirSync(dir).find(
    (name) => blocked.test(name) && !(prepared && ["HEAD.lock", "packed-refs.lock"].includes(name)),
  );
  check(!item, `Check active or unsupported Git state: ${dir}/${item}`);
}

async function policy(repo: string, commit: string) {
  const name = "AGENTS.md";
  if (await git(repo, "ls-tree", commit, "--", name))
    check(!sensitive(await git(repo, "show", `${commit}:${name}`)), "Check committed AGENTS.md for sensitivity.");
}

export async function repository(target: Target) {
  const { repo, branch } = target;
  paths(target);
  quiet(`${repo}/.git`);
  for (const name of ["info/grafts", "objects/info/alternates", "objects/info/http-alternates"])
    check(!exists(`${repo}/.git/${name}`), "History depends on another object store or grafts.");
  const config = entries(await git(repo, "config", "--no-includes", "--null", "--list"));
  check(
    !config.some((row) => /^(?:extensions\.partialclone|remote\..+\.(?:promisor|partialclonefilter))\n/iu.test(row)) &&
      !readdirSync(`${repo}/.git/objects/pack`).some((name) => name.endsWith(".promisor")),
    "Partial clones cannot be archived offline.",
  );
  for (const row of config) {
    const [key, value] = row.split("\n");
    check(
      !/^(?:filter\.|merge\..+\.driver$|core\.(?:worktree|sparsecheckout)|extensions\.|include|submodule\.)/iu.test(
        key,
      ),
      `Unsupported Git setting: ${key}`,
    );
    check(!(key === "cleanup.protect" && (value === branch || value === "*")), "Protected by cleanup.protect.");
    if (value === ref(branch) && key.startsWith("branch.") && key.endsWith(".merge"))
      check(!config.includes(`${key.slice(0, -5)}remote\n.`), "Another local branch tracks this one.");
  }
  await git(repo, "check-ref-format", ref(branch));
  const root = await git(repo, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--is-shallow-repository");
  check(root === `${repo}\n${repo}/.git\nfalse`, "Use the primary checkout of a complete repository.");
  const list = (await git(repo, "worktree", "list", "--porcelain", "-z")).split("\0\0").filter(Boolean);
  const [first, head, name] = entries(list[0]);
  const main = name?.slice("branch refs/heads/".length);
  const retained = head?.slice(5);
  check(
    first === `worktree ${repo}` && name === `branch ${ref(main)}` && primary.test(main) && oid.test(retained),
    "Unrecognized primary branch.",
  );
  const defaults = await git(repo, "for-each-ref", "--format=%(symref)", "refs/remotes/*/HEAD");
  check(
    !defaults.split("\n").some((remote) => remote.replace(/^refs\/remotes\/[^/]+\//u, "") === branch),
    "Remote default branch.",
  );
  await policy(repo, retained);
  return { main, retained, list };
}

function log(file: string) {
  if (!exists(file)) return { changes: [], hash: digest([]), at: 0, id: undefined, first: undefined };
  const id = stamp(file);
  const data = text(file);
  const lines = data ? data.trimEnd().split("\n") : [];
  const changes = lines.map((line) => {
    const match = /^([\da-f]{40}) ([\da-f]{40}) .+ (\d+) [-+]\d{4}(?:\t(.*))?$/u.exec(line);
    check(match, "Unrecognized reflog entry.");
    return { from: match[1], to: match[2], at: Number(match[3]) * 1000, action: match[4] ?? "" };
  });
  return { changes, hash: digest(changes), at: lstatSync(file).mtimeMs, id, first: lines[0] };
}

export const branchLog = ({ repo, branch }: Target) => log(`${repo}/.git/logs/${ref(branch)}`);
export const headLog = (admin: string) => log(`${admin}/logs/HEAD`);

function privateObjects(admin: string) {
  return ["AUTO_MERGE", "REBASE_HEAD", "ORIG_HEAD"].flatMap((name) => {
    const file = path.join(admin, name);
    if (!exists(file)) return [];
    stamp(file);
    const id = text(file).trim();
    check(oid.test(id), "Unexpected private Git object.");
    return [id];
  });
}

export function seal(checkout: string, admin: string, history = headLog(admin).hash) {
  const files = [".git", "HEAD", "gitdir", "commondir"].map((name) => {
    const file = path.join(name === ".git" ? checkout : admin, name);
    return [stamp(file), hash(readFileSync(file))];
  });
  return digest([files, history]);
}

function registration({ repo, branch, checkout }: Target, tip: string, admin?: string) {
  const common = `${repo}/.git`;
  const loose = `${common}/${ref(branch)}`;
  const looseID = exists(loose) ? stamp(loose) : undefined;
  if (looseID) {
    check(text(loose) === `${tip}\n`, "Unexpected or symbolic branch.");
  }
  const history = branchLog({ repo, branch });
  check(oid.test(tip), "Unexpected branch tip.");
  const generation = [stamp(repo), stamp(common), branch];
  const branchID = digest(generation);
  const creation = history.changes.find(({ from }) => /^0+$/u.test(from));
  const changes = [...history.changes];
  let since = history.at;
  let sealID: string | undefined;
  if (checkout && admin) {
    check(path.dirname(admin) === `${common}/worktrees`, "Unexpected Git directory.");
    quiet(admin);
    const known = new Set([
      "HEAD",
      "ORIG_HEAD",
      "AUTO_MERGE",
      "REBASE_HEAD",
      "gitdir",
      "commondir",
      "index",
      "logs",
      "refs",
      "COMMIT_EDITMSG",
      "FETCH_HEAD",
    ]);
    check(
      readdirSync(admin).every((name) => known.has(name)),
      "Unexpected worktree administration files.",
    );
    check(
      !exists(`${admin}/refs`) ||
        !readdirSync(`${admin}/refs`, { recursive: true, encoding: "utf8" }).some(
          (name) => !lstatSync(path.join(admin, "refs", name)).isDirectory(),
        ),
      "Worktree has private refs.",
    );
    const pointer = `${checkout}/.git`;
    check(
      text(pointer) === `gitdir: ${admin}\n` &&
        text(`${admin}/gitdir`) === `${pointer}\n` &&
        text(`${admin}/commondir`) === "../..\n",
      "Checkout registration changed.",
    );
    const head = headLog(admin);
    since = Math.max(since, head.at);
    check(text(`${admin}/HEAD`) === `ref: ${ref(branch)}\n`, "Checkout HEAD changed.");
    generation.push(...[checkout, pointer, admin, `${admin}/gitdir`].map(stamp));
    changes.push(...head.changes);
    sealID = seal(checkout, admin, head.hash);
  }
  const logbook = [...new Set([tip, ...changes.flatMap(({ from, to }) => [from, to])])].filter(
    (id) => !/^0+$/u.test(id),
  );
  return {
    branchID,
    looseID,
    creation,
    logbook,
    extra: admin ? privateObjects(admin) : [],
    generation: digest(generation),
    history: history.hash,
    registration: sealID,
    since: Math.max(since, ...changes.map(({ at }) => at)),
  };
}

export async function identity(target: Target) {
  const { repo, branch, checkout } = target;
  const { list, main, retained } = await repository(target);
  const tip = await git(repo, "rev-parse", "--verify", `${ref(branch)}^{commit}`);
  const found = list.filter((row) => entries(row).includes(`branch ${ref(branch)}`));
  if (checkout)
    check(
      found.length === 1 && found[0] === `worktree ${checkout}\0HEAD ${tip}\0branch ${ref(branch)}`,
      "Checkout moved, locked or shared.",
    );
  else check(found.length === 0, "Branch is checked out.");
  if (tip !== retained) await policy(repo, tip);
  const admin = checkout ? await git(checkout, "rev-parse", "--absolute-git-dir") : undefined;
  return {
    main,
    retained,
    tip,
    admin,
    config: hash(readFileSync(`${repo}/.git/config`)),
    ...registration(target, tip, admin),
  };
}

export function pinned(target: Target, snap: Awaited<ReturnType<typeof identity>>) {
  paths(target);
  const current = registration(target, snap.tip, snap.admin);
  check(
    current.generation === snap.generation &&
      current.history === snap.history &&
      current.registration === snap.registration &&
      current.looseID === snap.looseID &&
      digest(current.extra) === digest(snap.extra),
    "Different checkout or branch generation.",
  );
}
