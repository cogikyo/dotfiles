import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Schema } from "effect";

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

function commands(signal: AbortSignal) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  const invoke = async (cwd: string, bin: string, args: string[]) => {
    signal.throwIfAborted();
    const result = await run(bin, args, { cwd, signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env });
    if (result.stderr && !args.includes("fetch") && !args.includes("remove")) throw new Error("Git reported a warning");
    return result.stdout.replace(/\n$/u, "");
  };
  const git = (cwd: string, ...args: string[]) => invoke(cwd, "git", ["-c", "core.fsmonitor=false", ...args]);
  return { git, invoke };
}

type Git = ReturnType<typeof commands>["git"];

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

async function removable(git: Git, tree: Checkout) {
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
  await git(main, "merge-base", "--is-ancestor", tip, current.retained);
  return current.retained;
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
