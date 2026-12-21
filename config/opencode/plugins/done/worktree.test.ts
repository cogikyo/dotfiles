import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Replays } from "./replay.ts";
import { advance, committed, creation, observe, remove, verifyLanding, type Checkout } from "./worktree.ts";

const signal = new AbortController().signal;
let root: string;
let main: string;
let dir: string;
let base: string;
let tree: Checkout;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const add = () => `git worktree add -b feature -- ${dir} ${base}`;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "done-git-"));
  main = `${root}/main`;
  dir = `${main}/.worktrees/feature`;
  git(root, "init", "-b", "main", main);
  git(main, "config", "user.email", "test@example.invalid");
  git(main, "config", "user.name", "Test");
  git(main, "config", "commit.gpgSign", "false");
  git(main, "config", "core.hooksPath", "/dev/null");
  writeFileSync(`${main}/.gitignore`, ".worktrees/\nprivate\n");
  git(main, "add", ".gitignore");
  git(main, "commit", "-m", "initial");
  base = git(main, "rev-parse", "HEAD");
  git(main, "worktree", "add", "-b", "feature", "--", dir, base);
  tree = await observe(creation(add(), main)!, signal);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

async function work(land = true) {
  writeFileSync(`${dir}/file`, "reviewed");
  git(dir, "add", "file");
  const output = git(dir, "commit", "-m", "work");
  const record = committed("git commit -F - <<'EOF'\nwork\nEOF", output);
  if (!record) throw new Error("missing commit");
  tree = await advance(tree, record.prefix, signal);
  if (land) git(main, "merge", "--ff-only", "feature");
}

const close = (guard = () => {}) => remove(tree, guard, signal);

test("only the literal add and single quoted heredoc commit are recognized", () => {
  expect(creation(add(), main)?.dir).toBe(dir);
  for (const command of [`echo ${add()}`, `${add()} && true`, add().replace(" -b feature", ""), `${add()}\ntrue`])
    expect(creation(command, main)).toBeUndefined();
  expect(creation(add(), "/different")).toBeUndefined();
  expect(committed("git commit -F - <<'EOF'\nfoo\nEOF\ntrue\nEOF", "[feature abcdef0] text")).toBeFalsy();
});

test("verified landed work removes only the owned checkout and named local branch", async () => {
  await work();
  await close();
  expect(existsSync(dir)).toBe(false);
  expect(git(main, "branch", "--list", "feature")).toBe("");
  expect(git(main, "rev-parse", "HEAD")).toBe(tree.tip);
});

test("a rebased edit keeps the unique upstream substitution on the adjacent line", async () => {
  const save = (cwd: string, text: string, ...args: string[]) => {
    writeFileSync(`${cwd}/file`, text);
    git(cwd, "add", "file");
    git(cwd, "commit", ...args);
  };
  git(main, "branch", "-m", "master");
  save(main, "title\nmail\n", "-m", "base");
  git(dir, "merge", "--ff-only", "master");
  save(dir, "rename\nmail\n", "-m", "work");
  const tip = git(dir, "rev-parse", "HEAD");
  save(main, "title\nfield\n", "-m", "upstream");
  save(main, "rename\nfield\n", "-C", tip);
  git(main, "worktree", "remove", dir);
  git(main, "branch", "-D", "feature");
  const replay = { proofs: new Replays(new Set()), removed: async () => !existsSync(dir) };
  await verifyLanding(signal, main, "refs/heads/master", { tips: [tip], replay });
});

test("fetches origin and refuses a locally landed tip absent upstream", async () => {
  git(root, "init", "--bare", "origin");
  git(main, "remote", "add", "origin", `${root}/origin`);
  git(main, "push", "-u", "origin", "main");
  await work();
  expect(await close().catch(String)).toContain("fresh upstream");
  expect(existsSync(dir)).toBe(true);
  git(main, "push", "origin", "main");
  await close();
  expect(existsSync(dir)).toBe(false);
});

test("keeps a checkout with a running process inside", async () => {
  await work();
  const child = Bun.spawn(["sleep", "30"], { cwd: dir });
  try {
    expect(await close().catch(String)).toContain("process in checkout");
    expect(existsSync(dir)).toBe(true);
  } finally {
    child.kill();
    await child.exited;
  }
});

for (const scenario of [
  "fresh",
  "unlanded",
  "dirty",
  "ignored",
  "locked",
  "reused",
  "moved",
  "in-progress",
  "hidden",
  "shared",
  "failed-fetch",
]) {
  test(`protects ${scenario} work`, async () => {
    if (scenario !== "fresh") await work(scenario !== "unlanded");
    if (scenario === "dirty") writeFileSync(`${dir}/file`, "unfinished");
    if (scenario === "ignored") writeFileSync(`${dir}/private`, "asset");
    if (scenario === "locked") git(main, "worktree", "lock", dir);
    if (scenario === "reused") {
      git(main, "worktree", "remove", dir);
      git(main, "worktree", "add", dir, "feature");
    }
    if (scenario === "moved") git(dir, "commit", "--allow-empty", "-m", "later");
    if (scenario === "in-progress") writeFileSync(`${git(dir, "rev-parse", "--absolute-git-dir")}/MERGE_HEAD`, base);
    if (scenario === "hidden") git(dir, "update-index", "--assume-unchanged", "file");
    if (scenario === "failed-fetch") {
      git(main, "remote", "add", "origin", `${root}/missing`);
      git(main, "update-ref", "refs/remotes/origin/main", tree.tip);
      git(main, "branch", "-u", "origin/main", "main");
    }
    let calls = 0;
    const error = await close(() => {
      if (scenario === "shared" && ++calls >= 3) throw new Error("another owner");
    }).catch(String);
    expect(error).toBeTruthy();
    expect(existsSync(dir)).toBe(true);
    expect(git(main, "branch", "--list", "feature")).toContain("feature");
  });
}
