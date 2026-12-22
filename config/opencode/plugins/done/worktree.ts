import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Schema } from "effect";
import { compare, type Found, Unlanded } from "./edits.ts";

const name = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const oid = /^[0-9a-f]{40}$/u;
const tree = /^\/[\w./-]+$/u;
const add = /^git worktree add -b ([A-Za-z0-9][\w.-]*) -- (\/[\w./-]+) ([0-9a-f]{40})$/u;
const commit = /^git commit -F - <<'EOF'\n(?:(?!EOF\n)[^\n]*\n)+EOF\n?$/u;
const run = promisify(execFile);
const landed = path.resolve(import.meta.dirname, "../../skills/git/worktrees/landed.sh");

const Creation = Schema.Struct({
  main: Schema.String,
  dir: Schema.String,
  branch: Schema.String.check(Schema.isPattern(name)),
  base: Schema.String.check(Schema.isPattern(oid)),
});
type Creation = typeof Creation.Type;

export const Checkout = Schema.Struct({
  ...Creation.fields,
  identity: Schema.String,
  target: Schema.String.check(Schema.isPattern(name)),
  tip: Schema.String.check(Schema.isPattern(oid)),
});
export type Checkout = typeof Checkout.Type;

export function trackable(branch: string, dir: string) {
  if (!name.test(branch) || !name.test(path.basename(dir))) return false;
  const parent = path.dirname(dir);
  if (path.basename(parent) !== ".worktrees") return false;
  if (path.isAbsolute(dir)) return tree.test(dir) && path.dirname(parent) !== "/";
  return tree.test(`/${dir}`);
}

export function creation(command: string, main: string): Creation | undefined {
  const match = add.exec(command);
  if (!match) return;
  const [, branch, dir, base] = match;
  if (path.dirname(dir) !== path.join(main, ".worktrees") || !name.test(path.basename(dir))) return;
  return { main, dir, branch, base };
}

export function committed(command: string, output: string) {
  if (!commit.test(command)) return;
  const match = /^\[([\w.-]+) ([0-9a-f]{7,40})\] /u.exec(output);
  return match && { branch: match[1], prefix: match[2] };
}

export function revision(args: string[], output: string, exit: number | null) {
  if (args[0] === "commit") {
    const match = /^\[([^\s\]]+|detached HEAD) (?:\(root-commit\) )?([0-9a-f]{7,40})\] /mu.exec(output);
    if (!match) return;
    const [, branch, prefix] = match;
    const kind = args.includes("--amend") ? "amend" : "commit";
    return { prefix, branch, kind } as const;
  }
  const next = /error: could not apply ([0-9a-f]{7,40})\.\.\./u.exec(output)?.[1];
  const prefix = /^\[detached HEAD ([0-9a-f]{7,40})\] /mu.exec(output)?.[1];
  if (prefix && args.includes("--continue")) {
    if (exit === 1 && next) return { prefix, kind: "continue" as const, next };
    if (exit === 0) {
      const branch = /Successfully rebased and updated refs\/heads\/(\S+)\.$/mu.exec(output)?.[1];
      return { prefix, kind: "continue" as const, branch };
    }
  }
  if (exit === 1 && next) return { prefix: next, kind: "conflict" as const };
}

function requireProof(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true });
  requireProof(!stat.isSymbolicLink() && stat.birthtimeNs > 0n, "unknown filesystem identity");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function generation(dir: string) {
  return stamp(`${dir}/.git`);
}

function identity({ main, dir, branch }: Creation) {
  requireProof(path.dirname(dir) === `${main}/.worktrees` && name.test(path.basename(dir)), "unexpected checkout");
  requireProof(realpathSync(main) === main && realpathSync(dir) === dir, "path redirected");
  const admin = `${main}/.git/worktrees/${path.basename(dir)}`;
  requireProof(realpathSync(admin) === admin, "Git directory redirected");
  return [main, dir, `${dir}/.git`, admin, `${admin}/gitdir`, `${main}/.git/logs/refs/heads/${branch}`]
    .map(stamp)
    .join("/");
}

function commands(signal: AbortSignal, isolated?: Record<string, string>) {
  const env = {
    ...(isolated ?? Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))),
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  const invoke = async (cwd: string, bin: string, args: string[], encoding: BufferEncoding = "utf8") => {
    signal.throwIfAborted();
    const options = { cwd, signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env, encoding };
    const result = await run(bin, args, options);
    if (result.stderr && !args.includes("fetch") && !args.includes("remove")) throw new Error("Git reported a warning");
    return result.stdout.replace(/\n$/u, "");
  };
  const git = (cwd: string, ...args: string[]) => invoke(cwd, "git", ["-c", "core.fsmonitor=false", ...args]);
  return { git, invoke };
}

export type Git = ReturnType<typeof commands>["git"];

export function inspect(signal: AbortSignal) {
  return commands(signal).git;
}

const paths = ["--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z"];

export async function readCommits(git: Git, main: string, prefixes: Set<string>) {
  if (!prefixes.size) return [];
  const names = await git(
    main,
    "log",
    "--no-walk=unsorted",
    "--format=%x00%H %P",
    "--root",
    ...paths,
    ...prefixes,
    "--",
  ).catch(() => {
    throw new Error(`Verify the recorded commits ${[...prefixes].slice(0, 4).join(", ")} still resolve in ${main}.`);
  });
  return names
    .slice(1)
    .split("\0\0")
    .map((entry) => {
      const [header, ...files] = entry.replace("\0\n", "\0").split("\0");
      const [hash, ...parents] = header.split(" ");
      return { hash, parents: parents.join(" "), files: new Set(files.filter(Boolean)) };
    });
}

export async function checkoutFiles(git: Git, { main, base, tip }: Pick<Checkout, "main" | "base" | "tip">) {
  return (await git(main, "diff", ...paths, base, tip, "--")).split("\0");
}

export async function destination(git: Git, dir: string) {
  const list = (await git(dir, "worktree", "list", "--porcelain", "-z")).split("\0");
  const main = list[0].slice("worktree ".length);
  const branch = list[2]?.match(/^branch refs\/heads\/(.+)$/u)?.[1];
  if (!branch || !path.isAbsolute(main)) throw new Error(`Verify the main checkout and target for ${dir}.`);
  const ref = `refs/heads/${branch}`;
  if (branch !== "main" && branch !== "master" && (await git(main, "branch", "--list", "main", "master")))
    throw new Error(`Verify the integration target in ${main}; the main checkout is on ${branch}.`);
  const upstream = await git(main, "for-each-ref", "--format=%(upstream)", ref);
  if (upstream) return { main, branch, list, refs: [ref, upstream] };
  const remote = await git(main, "remote");
  if (!remote) return { main, branch, list, refs: [ref] };
  const origin = `refs/remotes/origin/${branch}`;
  if (!remote.split("\n").includes("origin") || !(await git(main, "for-each-ref", "--format=%(objectname)", origin)))
    throw new Error(`Verify the integration branch and refresh ${origin} in ${main}.`);
  return { main, branch, list, refs: [origin] };
}

type Landing = {
  tips: string[];
  bases?: Map<string, string>;
  rewritten?: Map<string, string>;
};

async function unchanged(git: Git, dir: string, target: string, { tip, base }: { tip: string; base?: string }) {
  const tree = await git(dir, "rev-parse", "--verify", `${target}^{tree}`);
  try {
    const options = base ? [`--merge-base=${base}`] : [];
    return (await git(dir, "merge-tree", "--write-tree", "--no-messages", ...options, target, tip)) === tree;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1 && "stderr" in error && !error.stderr)
      return false;
    throw error;
  }
}

async function uncovered(
  git: (...args: string[]) => Promise<string>,
  { tips: revisions, bases, target }: Landing & { target: string },
  replaced: (hash: string) => boolean,
) {
  const lines = async (...args: string[]) => (await git(...args)).split("\n").filter(Boolean);
  const left = new Set(await lines("rev-list", ...revisions, `^${target}`, "--"));
  for (const hash of left) if (replaced(hash)) left.delete(hash);
  const tips: string[] = [];
  let next = left.size ? revisions : [];
  while (next.length) {
    const heads = await lines("merge-base", "--independent", ...next);
    for (const tip of heads) {
      const base = bases?.get(tip);
      const range = [tip, `^${target}`, ...(base ? [`^${base}`] : [])];
      for (const hash of await lines("rev-list", ...range, "--")) left.delete(hash);
    }
    tips.push(...heads);
    next = [...left];
  }
  return tips;
}

async function integrated(
  signal: AbortSignal,
  dir: string,
  { target, ref }: { target: string; ref: string },
  landing: Landing,
): Promise<Found[]> {
  const git = inspect(signal);
  const { bases, rewritten = new Map() } = landing;
  const replaced = (hash: string) => {
    const chain = new Set<string>();
    for (let next = rewritten.get(hash); next && !chain.has(next); next = rewritten.get(next)) chain.add(next);
    return !chain.has(hash) && landing.tips.some((tip) => chain.has(tip));
  };
  const tips = await uncovered((...args) => git(dir, ...args), { ...landing, target }, replaced);
  if (!tips.length) return [];
  const objects = await git(dir, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  const format = await git(dir, "rev-parse", "--show-object-format");
  const context = commands(signal, {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
  });
  const isolated = context.git;
  const tmp = await mkdtemp(path.join(tmpdir(), "done-merge-"));
  try {
    await isolated(
      tmp,
      "init",
      "--bare",
      "--quiet",
      "--template=",
      "--initial-branch=done",
      `--object-format=${format}`,
    );
    const found = await Array.fromAsync(tips, async (tip) => {
      const change = { tip, base: bases?.get(tip) };
      if (await unchanged(isolated, tmp, target, change)) return [];
      const log = await isolated(
        tmp,
        "log",
        "--right-only",
        "--cherry-mark",
        "--format=%m%H",
        `${tip}...${target}`,
        "--",
      );
      const matches = log.split("\n").filter((line) => line.startsWith("="));
      const ancestors = await Array.fromAsync(matches, (line) => unchanged(isolated, tmp, line.slice(1), change));
      if (ancestors.some(Boolean)) return [];
      const bytes = (...args: string[]) => context.invoke(tmp, "git", args, "latin1");
      return compare(bytes, { tip, target, place: `${ref} in ${dir}` }, replaced);
    });
    return found.flat();
  } finally {
    await rm(tmp, { force: true, recursive: true });
  }
}

export async function verifyLanding(signal: AbortSignal, dir: string, ref: string, landing: Landing) {
  const git = inspect(signal);
  const resolve = () =>
    git(dir, "rev-parse", "--verify", `${ref}^{commit}`).catch(() => {
      throw new Error(`Verify ${ref} exists in ${dir} and refresh the ref if necessary.`);
    });
  const target = await resolve();
  const found = await integrated(signal, dir, { target, ref }, landing).catch((error: unknown) => {
    if (error instanceof Unlanded) throw error;
    throw new Error(
      `Git could not compare ${landing.tips[0]} to ${ref} in ${dir}. Check the commit objects and history.`,
    );
  });
  if ((await resolve()) !== target) throw new Error(`${ref} moved in ${dir}. Recheck delivery before retrying.`);
  return found;
}

export async function verifyFiles(signal: AbortSignal, dir: string, targets: string[], files: Map<string, boolean>) {
  const git = inspect(signal);
  const names = [...files.keys()];
  const found = await Array.fromAsync({ length: Math.ceil(names.length / 32) }, async (_, i) => {
    const batch = names.slice(i * 32, (i + 1) * 32);
    const index = await git(dir, "--literal-pathspecs", "ls-files", "-v", "-z", "--", ...batch);
    if (index.split("\0").some((line) => line && !line.startsWith("H ")))
      throw new Error(`Review hidden or conflicted index entries for the session's files in ${dir}.`);
    const pending = batch.filter((file) => files.get(file));
    if (!pending.length) return [];
    const args = ["--", ...pending];
    const dirty = await git(
      dir,
      "--literal-pathspecs",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      ...args,
    );
    if (dirty) throw new Error(`Review and finish the changes to ${dirty.split("\0")[0].slice(3)} in ${dir}.`);
    return await Promise.all(
      targets.map(async (ref) => {
        const diff = await git(dir, "--literal-pathspecs", "diff", ...paths, ref, "HEAD", ...args);
        return diff ? verifyLanding(signal, dir, ref, { tips: ["HEAD"] }) : [];
      }),
    );
  });
  return found.flat(2);
}

async function refs(git: Git, { main, dir, branch }: Creation) {
  const list = (await git(main, "worktree", "list", "--porcelain", "-z")).split("\0\0");
  const [first, head, ref] = list[0].split("\0");
  const target = ref?.match(/^branch refs\/heads\/([\w.-]+)$/u)?.[1];
  requireProof(
    first === `worktree ${main}` && target && name.test(target) && target !== branch,
    "main checkout changed",
  );
  const tip = await git(main, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
  const record = `worktree ${dir}\0HEAD ${tip}\0branch refs/heads/${branch}`;
  const owners = list.filter((item) => item.split("\0").includes(`branch refs/heads/${branch}`));
  requireProof(owners.length === 1 && owners[0] === record, "worktree changed, shared or locked");
  requireProof(
    (await git(dir, "rev-parse", "--absolute-git-dir")) === `${main}/.git/worktrees/${path.basename(dir)}`,
    "wrong worktree registration",
  );
  return { target, tip, retained: head.slice(5) };
}

export async function observe(tree: Creation, signal: AbortSignal): Promise<Checkout> {
  const id = identity(tree);
  const { target, tip } = await refs(commands(signal).git, tree);
  requireProof(tree.base === tip && identity(tree) === id, "not the newly created checkout");
  return { ...tree, target, tip, identity: id };
}

export async function advance(tree: Checkout, prefix: string, signal: AbortSignal): Promise<Checkout> {
  const { git } = commands(signal);
  const { target, tip } = await refs(git, tree);
  requireProof(
    target === tree.target && tip.startsWith(prefix) && identity(tree) === tree.identity,
    "commit identity changed",
  );
  requireProof(
    (await git(tree.dir, "rev-list", "--parents", "-1", "HEAD")) === `${tip} ${tree.tip}`,
    "unobserved work",
  );
  return { ...tree, tip };
}

async function clean(git: Git, dir: string) {
  requireProof(
    !(await git(dir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching")),
    "dirty or ignored files",
  );
}

function unused(dir: string) {
  const uid = process.getuid?.();
  requireProof(uid !== undefined, "cannot verify process ownership");
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      if (lstatSync(`/proc/${entry}`).uid !== uid) continue;
      const cwd = readlinkSync(`/proc/${entry}/cwd`);
      requireProof(cwd !== dir && !cwd.startsWith(`${dir}/`), "process in checkout");
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOENT" || error.code === "ESRCH" || error.code === "EACCES")
        )
      )
        throw error;
    }
  }
}

export async function verifyCheckout(git: Git, tree: Checkout) {
  const { main, dir, branch, tip, base } = tree;
  requireProof(tip !== base, "no verified session commit");
  requireProof(identity(tree) === tree.identity, "checkout replaced");
  const current = await refs(git, tree);
  requireProof(current.tip === tip && current.target === tree.target, "branch changed");
  const policy = await git(main, "for-each-ref", "--format=%(refname) %(upstream)", "refs/heads");
  requireProof(
    !policy
      .split("\n")
      .some(
        (line) =>
          line.endsWith(` refs/heads/${branch}`) ||
          (line.startsWith(`refs/heads/${branch} `) && line.trim() !== `refs/heads/${branch}`),
      ),
    "branch has tracking dependencies",
  );
  await clean(git, dir);
  requireProof(
    !(await git(dir, "ls-files", "-v", "-z")).split("\0").some((line) => line && !line.startsWith("H ")),
    "hidden index state",
  );
  await git(main, "merge-base", "--is-ancestor", base, tip);
  return current.retained;
}

export async function removable(git: Git, tree: Checkout) {
  const retained = await verifyCheckout(git, tree);
  await git(tree.main, "merge-base", "--is-ancestor", tree.tip, retained);
  return retained;
}

type Guard = () => void | Promise<void>;

async function refresh(git: Git, { main, target }: Checkout, retained: string, guard: Guard) {
  const remote = await git(main, "remote");
  if (!remote) return;
  requireProof(remote === "origin", "ambiguous remotes");
  const upstream = `refs/remotes/origin/${target}`;
  requireProof(
    (await git(main, "rev-parse", "--symbolic-full-name", "@{upstream}")) === upstream,
    "unexpected upstream",
  );
  await guard();
  await git(
    main,
    "fetch",
    "--no-prune",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    "--no-auto-maintenance",
    "origin",
    `refs/heads/${target}:${upstream}`,
  );
  requireProof((await git(main, "rev-parse", "--verify", upstream)) === retained, "main differs from fresh upstream");
}

export async function remove(tree: Checkout, guard: Guard, signal: AbortSignal) {
  const { git, invoke } = commands(signal);
  const { main, dir, branch, tip } = tree;
  await guard();
  const retained = await removable(git, tree);
  await refresh(git, tree, retained, guard);
  await guard();
  await invoke(main, landed, [dir, retained]);
  requireProof((await removable(git, tree)) === retained, "target changed after landing check");
  await clean(git, dir);
  unused(dir);
  await guard();
  requireProof(identity(tree) === tree.identity, "checkout replaced");
  await git(main, "worktree", "remove", "--", dir);
  const list = (await git(main, "worktree", "list", "--porcelain", "-z")).split("\0");
  requireProof(
    !existsSync(dir) && !list.includes(`worktree ${dir}`) && !list.includes(`branch refs/heads/${branch}`),
    "checkout still registered",
  );
  requireProof((await git(main, "symbolic-ref", "HEAD")) === `refs/heads/${tree.target}`, "target switched");
  requireProof((await git(main, "rev-parse", "--verify", "HEAD")) === retained, "main moved");
  requireProof((await git(main, "rev-parse", "--verify", `refs/heads/${branch}`)) === tip, "branch moved");
  await guard();
  await git(main, "branch", "-d", "--", branch);
  requireProof(!(await git(main, "branch", "--list", "--", branch)), "branch still present");
}
