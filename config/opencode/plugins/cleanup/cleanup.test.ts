import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Form } from "@opencode/schema/form";
import { rejects } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { archive, restore, saved, vault } from "./archive.ts";
import { usesCleanup } from "../guard/policy.ts";
import { afterLanding } from "../publish/landing.ts";
import { digest, invoke, stamp } from "./git.ts";
import { copies, fingerprint, locked, roster, version, who, type Copy } from "./owners.ts";
import { reconcile } from "./remove.ts";
import { snapshot } from "./snapshot.ts";
import { cleanup, type Call, type Input } from "./tool.ts";

const owner = "ses_creator";
const maintainer = "ses_maintainer";
const visitor = "ses_visitor";
const branch = "topic";
let root: string;
let repo: string;
let checkout: string;
let base: string;
let file: string;
let db: Database;
let call: Call;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: "/usr/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.org",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.org",
    },
  }).trimEnd();
}

function commit(dir: string, name: string, value = name) {
  writeFileSync(`${dir}/${name}`, value);
  git(dir, "add", "--", name);
  git(dir, "commit", "-qm", name);
  return git(dir, "rev-parse", "HEAD");
}

const target = () => ({ repo, branch, checkout });
const denied = (attempt: Promise<unknown>, reason: RegExp | string) =>
  rejects(attempt, typeof reason === "string" ? new RegExp(RegExp.escape(reason), "u") : reason);
const run = (input: Input, by = owner) => cleanup({ ...call, owner: by }, input);
const create = (action: "create" | "attach" = "create", start = base) =>
  run({ ...target(), action, base: start }) as Promise<Copy>;
const inspect = (id: string) => run({ action: "inspect", id }) as Promise<{ snapshot: string; merged: boolean }>;
const release = async (id: string, fields: Partial<Input> = {}) =>
  run({ action: "release", id, snapshot: (await inspect(id)).snapshot, ...fields });
const sweep = (by = maintainer) => run({ ...target(), action: "sweep" }, by);
const publish = (tip: string, by = owner) =>
  afterLanding({ file, repo, branch, tip, root: by, message: "publish-call" }, new AbortController().signal);

function session(id: string, metadata = {}, directory = repo) {
  db.run("INSERT OR REPLACE INTO session_v2 (id,title,directory,metadata) VALUES (?,?,?,?)", [
    id,
    `Title of ${id}`,
    directory,
    JSON.stringify(metadata),
  ]);
}

function message(id: string, seq: number, content: object[], by = owner) {
  db.run("INSERT INTO session_message VALUES (?,?,?,'assistant',?,?)", [
    id,
    by,
    seq,
    Date.now(),
    JSON.stringify({ content }),
  ]);
}

function visit(by: string, active = false) {
  const key = `plugin:0064006f006e0065:task/${by}/checkout`;
  const now = Date.now();
  const value = { session: by, dir: checkout, at: now };
  if (active) {
    message("msg_visit", 1, [{ type: "tool", id: "call", state: { status: "running" } }], by);
    Object.assign(value, { messageID: "msg_visit", callID: "call", read: true });
  }
  db.run("INSERT OR REPLACE INTO kv VALUES (?,?,?)", [key, JSON.stringify(value), now]);
}

beforeEach(() => {
  root = mkdtempSync("/tmp/opencode/cleanup-test-");
  repo = `${root}/project`;
  checkout = `${repo}/.worktrees/topic`;
  file = `${root}/test.db`;
  mkdirSync(repo);
  git(repo, "init", "--template=", "-qb", "master");
  base = commit(repo, ".gitignore", ".worktrees/\nnode_modules\n.ruff_cache/\n*.local\n");
  db = new Database(file, { create: true });
  db.run(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, title TEXT, directory TEXT,
      metadata TEXT, time_created INTEGER DEFAULT 0, time_busy INTEGER, time_idle INTEGER, time_suspended INTEGER, time_archived INTEGER,
      time_compacting INTEGER, revert TEXT, doorbell INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, ordinal INTEGER, data TEXT);
    CREATE TABLE session_inbox (id TEXT, session_id TEXT, type TEXT, payload TEXT, enqueued_seq INTEGER);
    CREATE TABLE job (id TEXT, session_id TEXT, status TEXT);
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT, time_updated INTEGER);
  `);
  session(owner);
  session(maintainer, {
    sessionRole: { root: maintainer, role: "contributor", term: "ongoing", scope: "Leftovers" },
  });
  session(visitor);
  call = {
    file,
    owner,
    message: "msg_cleanup",
    turn: () => {},
    selected: async () => undefined,
    signoff: async () => {},
  };
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("a clean linear replay stays landed after a later conflicting edit; a partial replay or dirty copy does not", async () => {
  const item = await create();
  const first = commit(checkout, "one", "type Session = {\n  token: string;\n};\n");
  const tip = commit(checkout, "two");
  commit(repo, "other");
  git(repo, "cherry-pick", first);
  const partial = await snapshot(target());
  expect(partial.merged).toBe(false);
  expect(await publish(tip)).toContain("Left topic");
  git(repo, "cherry-pick", tip);
  commit(repo, "one", "later\n");
  const replayed = await snapshot(target());
  expect(replayed.unique).toHaveLength(2);
  expect(replayed.merged).toBe(true);
  expect(fingerprint(partial)).toBe(fingerprint(replayed));
  expect(version(item, partial)).not.toBe(version(item, replayed));
  await denied(run({ action: "release", id: item.id, snapshot: version(item, partial) }), "changed");
  writeFileSync(`${checkout}/one`, "dirty");
  expect((await snapshot(target())).merged).toBe(false);
});

test("a release on preview names and locks the exact origin/master that contains the topic", async () => {
  git(repo, "switch", "-qc", "preview");
  const { id } = await create();
  const tip = commit(checkout, "feature");
  const remote = "refs/remotes/origin/master";
  git(repo, "update-ref", "refs/remotes/origin/other", tip);
  git(repo, "symbolic-ref", "refs/remotes/origin/main", `refs/heads/${branch}`);
  expect((await snapshot(target())).merged).toBe(false);
  git(repo, "update-ref", remote, tip);
  const proof = { main: "preview", retained: base, merged: true, mergedRef: remote, mergedOid: tip };
  expect(await snapshot(target())).toMatchObject(proof);
  writeFileSync(`${checkout}/draft`, "still working");
  expect((await inspect(id)).merged).toBe(false);
  rmSync(`${checkout}/draft`);

  call.turn = () => {
    if (!existsSync(`${vault(file)}/${id}/verified`)) return;
    call.turn = () => {};
    git(repo, "update-ref", remote, base, tip);
  };
  await denied(release(id), /Check git update-ref/u);
  expect(git(checkout, "rev-parse", "HEAD")).toBe(tip);
  expect((await inspect(id)).merged).toBe(false);
  git(repo, "update-ref", remote, tip);
  expect(await release(id)).toMatchObject({ why: expect.stringContaining("merged into origin/master") });
  expect(existsSync(checkout)).toBe(false);
  expect(git(repo, "branch", "--list", branch)).toBe("");
  expect(git(repo, "rev-parse", "HEAD")).toBe(base);
  expect(git(repo, "rev-parse", remote)).toBe(tip);
  expect(saved(`${vault(file)}/${id}`).snapshot).toMatchObject(proof);
});

test("a replay on a default branch can prove a landing without switching preview", async () => {
  git(repo, "switch", "-qc", "preview");
  const item = await create();
  const tip = commit(checkout, "feature");
  git(repo, "switch", "-q", "master");
  commit(repo, "other");
  git(repo, "cherry-pick", tip);
  const mergedOid = commit(repo, "feature", "later edit");
  git(repo, "switch", "-q", "preview");
  const first = await snapshot(target());
  expect(first).toMatchObject({ merged: true, mergedRef: "refs/heads/master", mergedOid });
  git(repo, "branch", "-m", "master", "main");
  const second = await snapshot(target());
  expect(second).toMatchObject({ merged: true, mergedRef: "refs/heads/main", mergedOid });
  expect(version(item, second)).toBe(version(item, first));
  git(repo, "update-ref", "refs/remotes/origin/main", mergedOid);
  git(repo, "update-ref", "-d", "refs/heads/main", mergedOid);
  expect(await snapshot(target())).toMatchObject({ merged: true, mergedRef: "refs/remotes/origin/main", mergedOid });
});

test("moving a Python call out of a loop is not a replay, even when git cherry ignores the indentation", async () => {
  covered();
  git(repo, "worktree", "add", "-q", "-b", branch, checkout);
  const tip = commit(checkout, "run.py", "for item in items:\n    process(item)\n    commit()\n");
  git(repo, "cherry-pick", tip);
  writeFileSync(`${repo}/run.py`, "for item in items:\n    process(item)\ncommit()\n");
  git(repo, "commit", "--amend", "-qam", "dedent");
  expect(git(repo, "cherry", "master", branch)).toBe(`- ${tip}`);
  expect((await snapshot(target())).merged).toBe(false);
  await denied(sweep(), /merged/iu);
  git(repo, "worktree", "remove", checkout);
  const item = await create("attach", tip);
  expect(await publish(tip)).toContain("Left topic");
  expect((await inspect(item.id)).merged).toBe(false);
});

test("an unpublished draft followed by its own revert cannot be swept as a squash", async () => {
  covered();
  git(repo, "worktree", "add", "-q", "-b", branch, checkout);
  const first = commit(checkout, "draft");
  const tip = commit(checkout, "more");
  commit(repo, "unrelated");
  git(repo, "cherry-pick", first);
  await denied(sweep(), /merged/iu);
  git(checkout, "revert", "--no-edit", tip);
  git(checkout, "revert", "--no-edit", first);
  expect(git(checkout, "rev-parse", "HEAD^{tree}")).toBe(git(repo, "rev-parse", `${base}^{tree}`));
  expect((await snapshot(target())).merged).toBe(false);
  await denied(sweep(), /merged/iu);
  expect(existsSync(checkout)).toBe(true);
});

test("an empty commit cannot stand in for an upstream patch", async () => {
  await create();
  git(checkout, "commit", "--allow-empty", "-qm", "draft");
  const tip = commit(checkout, "code");
  git(repo, "commit", "--allow-empty", "-qm", "unrelated");
  git(repo, "cherry-pick", tip);
  commit(repo, "code", "later change");
  expect((await snapshot(target())).merged).toBe(false);
});

test("a squash counts only when the conflict-free merge adds nothing to the primary tree", async () => {
  await create();
  commit(checkout, "one");
  commit(checkout, "two");
  commit(repo, "other");
  expect((await snapshot(target())).merged).toBe(false);
  writeFileSync(`${repo}/one`, "one");
  git(repo, "add", "one");
  commit(repo, "two");
  expect(git(repo, "cherry", "master", branch)).toMatch(/^\+ .+\n\+ /u);
  expect((await snapshot(target())).merged).toBe(true);
  commit(repo, "one", "different");
  expect((await snapshot(target())).merged).toBe(false);
});

test("ignored real caches are disposable, but the dependency symlink and tracked bytes survive receipt and restore", async () => {
  const { id } = await create();
  const tip = commit(checkout, "kept", "text\0and bytes\n");
  git(repo, "merge", "--ff-only", tip);
  mkdirSync(`${checkout}/node_modules/.bin`, { recursive: true });
  writeFileSync(`${checkout}/node_modules/tool`, "tool");
  symlinkSync("../tool", `${checkout}/node_modules/.bin/tool`);
  mkdirSync(`${checkout}/.ruff_cache`);
  writeFileSync(`${checkout}/.ruff_cache/version`, "cache");
  mkdirSync(`${repo}/sub/node_modules`, { recursive: true });
  mkdirSync(`${checkout}/sub`);
  symlinkSync(`${repo}/sub/node_modules`, `${checkout}/sub/node_modules`);
  expect((await inspect(id)).merged).toBe(true);
  await release(id);
  expect(existsSync(checkout)).toBe(false);
  expect(git(repo, "branch", "--list", branch)).toBe("");
  const dir = `${vault(file)}/${id}`;
  expect(copies(file)[0].receipt).toBe(id);
  for (const name of ["original", "admin", "gitfile"]) expect(existsSync(`${dir}/${name}`)).toBe(false);
  expect(readFileSync(`${dir}/tree.json`, "utf8")).not.toContain("node_modules/tool");
  const dest = `${root}/restore`;
  await restore(file, id, dest);
  expect(readFileSync(`${dest}/kept`, "utf8")).toBe("text\0and bytes\n");
  expect(readlinkSync(`${dest}/sub/node_modules`)).toBe(`${repo}/sub/node_modules`);
  expect(existsSync(`${dest}/node_modules/tool`)).toBe(false);
  expect(existsSync(`${dest}/.ruff_cache/version`)).toBe(false);
  const image = saved(dir);
  await locked(file, repo, async (_, save) => {
    const copy = structuredClone(image.item);
    save(copy);
    expect(await reconcile(file, copy, save)).toMatchObject({ id });
  });
  expect(copies(file)[0].receipt).toBe(id);
});

test("ignored cache entries cannot hide a protected symlink, .env, an untracked directory or other ignored data", async () => {
  await create();
  const dir = `${checkout}/node_modules`;
  mkdirSync(dir);
  symlinkSync(`${process.env.HOME}/.ssh`, `${dir}/hidden`);
  await denied(snapshot(target()), /protected/iu);
  rmSync(`${dir}/hidden`);
  writeFileSync(`${dir}/.env`, "private");
  await denied(snapshot(target()), /sensitive/iu);
  rmSync(`${dir}/.env`);
  writeFileSync(`${checkout}/unknown.local`, "data");
  await denied(snapshot(target()), /ignored/iu);
  rmSync(`${checkout}/unknown.local`);
  writeFileSync(`${checkout}/.gitignore`, ".worktrees/\n!node_modules/\n!node_modules/**\n");
  writeFileSync(`${dir}/unique`, "not ignored");
  expect((await snapshot(target())).copy?.untracked).toContain("node_modules/unique");
});

for (const cache of ["node_modules", ".ruff_cache"]) {
  test(`removing a tracked ${cache} file from the index cannot turn its edits into disposable data`, async () => {
    await create();
    const name = `${cache}/file`;
    mkdirSync(`${checkout}/${cache}`);
    writeFileSync(`${checkout}/${name}`, "tracked");
    git(checkout, "add", "-f", name);
    git(checkout, "commit", "-qm", "tracked");
    git(checkout, "rm", "--cached", name);
    writeFileSync(`${checkout}/${name}`, "only on disk");
    await denied(snapshot(target()), /ignored|cache/iu);
  });
}

test("CSS variables and Go references are edits, while credentials on disk and in the index stop inspection", async () => {
  await create();
  writeFileSync(`${checkout}/main.min.css`, "body{--secret:var(--foreground)}");
  writeFileSync(
    `${checkout}/sessions.go`,
    "token := session.AccessToken()\nvar row = Row{Secret: session.Secret, AccessToken: tokenValue}\n",
  );
  git(checkout, "add", "main.min.css", "sessions.go");
  expect((await snapshot(target())).merged).toBe(false);
  writeFileSync(`${checkout}/main.min.css`, "body{--api-key: var(--x, real_token_123)}");
  await denied(snapshot(target()), /secret/iu);
  writeFileSync(`${checkout}/main.min.css`, "body{--api-key: var(--x) real_token_123;}");
  await denied(snapshot(target()), /secret/iu);
  writeFileSync(`${checkout}/main.min.css`, "body{--api-key: var(--x)\n  real_token_123;}");
  await denied(snapshot(target()), /secret/iu);
  git(checkout, "restore", "main.min.css");
  for (const value of [
    "// Secret: abcdefgh,",
    "/* Row{Secret: abcdefgh} */",
    "var raw = `Row{Secret: abcdefgh}`",
    'var row = Row{Secret: "abcdefgh"}',
    ["token", '"abcdefghi"'].join(" := "),
    ["token", "abcdefghi"].join("="),
    ["api_key", "abcdefgh"].join(": "),
    ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
    `ghp_${"A".repeat(28)}`,
  ]) {
    writeFileSync(`${checkout}/sessions.go`, value);
    await denied(snapshot(target()), /secret/iu);
  }
  git(checkout, "add", "sessions.go");
  writeFileSync(`${checkout}/sessions.go`, "removed");
  await denied(snapshot(target()), /secret/iu);
});

test("an interrupted quarantine with the original ref rolls both directories back and leaves the branch alone", async () => {
  const item = await create();
  const snap = await snapshot(target());
  item.release = { snapshot: version(item, snap), line: "Test release", message: call.message };
  await locked(file, repo, async (_, save) => {
    save(item);
    const { dir } = await archive(file, item, snap);
    renameSync(checkout, `${dir}/original`);
    renameSync(snap.admin!, `${dir}/admin`);
    await restore(file, item.id, `${root}/before`);
    expect(await reconcile(file, item, save)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(base);
  });
});

test("recovery ignores old quarantine contents and refuses a mismatched receipt", async () => {
  const { id } = await create();
  await release(id);
  const dir = `${vault(file)}/${id}`;
  for (const name of ["original", "admin"]) mkdirSync(`${dir}/${name}`, { recursive: true });
  writeFileSync(`${dir}/original/.gitignore`, "not the archive");
  await restore(file, id, `${root}/old`);
  expect(readFileSync(`${root}/old/.gitignore`, "utf8")).toBe(readFileSync(`${repo}/.gitignore`, "utf8"));
  writeFileSync(`${dir}/receipt.json`, JSON.stringify({ id, snapshot: "wrong" }));
  await locked(file, repo, async ([item], save) => {
    await denied(reconcile(file, item, save), /receipt/iu);
  });
  expect(existsSync(`${dir}/original/.gitignore`)).toBe(true);
});

test("attach records the original branch across new commits, and a matching branch on release is optional", async () => {
  git(repo, "branch", branch);
  const item = await create("attach");
  expect(item.keep).toEqual([]);
  expect(item.attached).toBe(true);
  const tip = commit(checkout, "new");
  git(repo, "merge", "--ff-only", tip);
  await denied(release(item.id, { branch: "wrong" }), /branch/iu);
  await release(item.id, { branch });
  expect(git(repo, "branch", "--list", branch)).toBe("");
  expect(existsSync(checkout)).toBe(false);
});

test("a replacement branch at the original commit is not the attached branch", async () => {
  git(repo, "branch", branch);
  const { id } = await create("attach");
  git(repo, "update-ref", "-d", `refs/heads/${branch}`, base);
  git(repo, "update-ref", "--create-reflog", `refs/heads/${branch}`, base);
  await denied(inspect(id), /branch/iu);
  expect(existsSync(checkout)).toBe(true);
});

test("undoing an old attach keep verifies that its reflog predates the checkout", async () => {
  git(repo, "branch", branch);
  const { id } = await create("attach");
  await locked(file, repo, async ([item], save) => {
    delete item.attached;
    delete item.initial;
    delete item.looseID;
    item.keep = ["branch"];
    save(item);
  });
  const tip = commit(checkout, "new");
  git(repo, "merge", "--ff-only", tip);
  session(owner, { closed: {} });
  await run({ action: "unkeep", id, what: "branch" }, maintainer);
  await run({ action: "resolve", id }, maintainer);
  expect(git(repo, "branch", "--list", branch)).toBe("");
});

test("keep is reversible by the owner; a Maintainer needs a closed owner and a clean landing", async () => {
  const { id } = await create();
  await run({ action: "keep", id, what: "both" });
  await denied(release(id), /retained/iu);
  const undo = { action: "unkeep", id, what: "checkout" } as const;
  await denied(run(undo, maintainer), /closed/iu);
  await run({ ...undo, what: "branch" });
  expect(copies(file)[0].keep).toEqual(["checkout"]);
  session(owner, { closed: {} });
  await denied(run(undo, visitor), /Maintainer/iu);
  writeFileSync(`${checkout}/pending`, "draft");
  await denied(run(undo, maintainer), /merged/iu);
  rmSync(`${checkout}/pending`);
  await run(undo, maintainer);
  expect(copies(file)[0].keep).toEqual([]);
  await run({ action: "resolve", id }, maintainer);
  expect(git(repo, "branch", "--list", branch)).toBe("");
});

test("finished visits and unrelated active lanes block unique drafts but not merged copies", async () => {
  const { id } = await create();
  const tip = commit(checkout, "topic");
  visit(visitor);
  db.run("INSERT INTO session_v2 (id,parent_id,title,time_busy,directory) VALUES ('ses_lane',?,?,1,?)", [
    visitor,
    "Doing other work",
    repo,
  ]);
  const line = `Discard ${checkout} because the approach was rejected.`;
  message("msg_decide", 1, [{ type: "text", text: line }]);
  message(call.message, 2, []);
  await denied(release(id, { decision: "msg_decide", reason: line }), `Title of ${visitor} (${visitor})`);
  git(repo, "merge", "--ff-only", tip);
  await release(id);
  expect(existsSync(checkout)).toBe(false);
});

test("open cwd, parked session, active lane, active read and process blockers are named", async () => {
  const { id } = await create();
  session(visitor, { $opencode_experimental_cwd: { absolute: checkout } });
  await denied(release(id), `Title of ${visitor} (${visitor})`);
  session(visitor, { park: {} }, checkout);
  await denied(release(id), visitor);
  session(visitor);
  db.run("INSERT INTO session_v2 (id,parent_id,title,directory,time_busy) VALUES ('ses_lane',?,?,?,1)", [
    owner,
    "Open lane",
    checkout,
  ]);
  await denied(release(id), "Open lane (ses_lane)");
  db.run("UPDATE session_v2 SET time_idle=2 WHERE id='ses_lane'");
  visit(visitor, true);
  await denied(release(id), visitor);
  db.run("UPDATE session_message SET data=json_set(data,'$.content[0].state.status','completed')");
  const child = spawn("cat", [], { cwd: checkout, stdio: "pipe" });
  try {
    await once(child, "spawn");
    await denied(release(id), `Process ${child.pid}`);
  } finally {
    child.stdin.end();
    await once(child, "close");
  }
  await release(id);
  expect(existsSync(checkout)).toBe(false);
});

test("a blocker never identifies a REFUSALS root, a fork through a closed lane, or an orphaned ancestor", async () => {
  const { id } = await create();
  db.run("UPDATE session_v2 SET title='[REFUSALS] Private' WHERE id=?", [visitor]);
  db.run(
    `INSERT INTO session_v2 (id,parent_id,fork_session_id,title,directory,metadata) VALUES
    ('ses_mid','ses_visitor',NULL,'Intermediate',?,'{"closed":{}}'),
    ('ses_fork',NULL,'ses_mid','Private fork',?,NULL),
    ('ses_orphan',NULL,'ses_missing','Orphan',?,NULL),
    ('ses_child','ses_missing',NULL,'Missing parent',?,NULL)`,
    [repo, checkout, repo, repo],
  );
  const current = roster(file);
  for (const hidden of [visitor, "ses_fork", "ses_orphan", "ses_child"])
    expect(who(current, hidden)).toBe("A hidden session");
  await denied(release(id), "Move A hidden session out of the checkout first.");
});

test("idle lanes of the owner and closed roots yield to release, but not a lane of another open root", async () => {
  const { id } = await create();
  for (const by of [owner, visitor])
    db.run("INSERT INTO session_v2 (id,parent_id,directory) VALUES (?,?,?)", [`${by}_lane`, by, checkout]);
  await denied(release(id), `${visitor}_lane`);
  session(visitor, { closed: {} });
  await release(id);
  expect(existsSync(checkout)).toBe(false);
});

test("a named Maintainer can resolve a proven release before the owner closes, not from the intent alone", async () => {
  const { id } = await create();
  const input = { action: "release", id, snapshot: (await inspect(id)).snapshot, to: maintainer, branch } as const;
  await run(input);
  const resolve = { action: "resolve", id } as const;
  await denied(run(resolve, visitor), /Maintainer/iu);
  await denied(run(resolve, maintainer), /exact deferred/iu);
  message(call.message, 1, [{ type: "tool", name: "cleanup", state: { status: "completed", input } }]);
  session(owner, { park: {} });
  await denied(run(resolve, maintainer), /held/iu);
  session(owner);
  await run(resolve, maintainer);
  expect(git(repo, "branch", "--list", branch)).toBe("");
});

for (const state of ["open", "closed"]) {
  test(`a preview deferral survives origin/master advancing while its owner is ${state}`, async () => {
    git(repo, "switch", "-qc", "preview");
    const { id } = await create();
    const tip = commit(checkout, "feature");
    const remote = "refs/remotes/origin/master";
    git(repo, "update-ref", remote, tip);
    const input = { action: "release", id, snapshot: (await inspect(id)).snapshot, to: maintainer } as const;
    await run(input);
    message(call.message, 1, [{ type: "tool", name: "cleanup", state: { status: "completed", input } }]);
    const next = git(repo, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "advance");
    git(repo, "update-ref", remote, next, tip);
    if (state === "closed") session(owner, { closed: {} });
    await run({ action: "resolve", id }, maintainer);
    expect(saved(`${vault(file)}/${id}`).snapshot.mergedOid).toBe(next);
    expect(existsSync(checkout)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });
}

test("only after the owner closes may a Maintainer resolve newly landed work beyond a stale deferral", async () => {
  const { id } = await create();
  await release(id, { to: maintainer });
  const tip = commit(checkout, "later");
  git(repo, "merge", "--ff-only", tip);
  const resolve = () => run({ action: "resolve", id }, maintainer);
  await denied(resolve(), /changed release/iu);
  session(owner, { closed: {} });
  await resolve();
  expect(saved(`${vault(file)}/${id}`).snapshot.tip).toBe(tip);
  expect(existsSync(checkout)).toBe(false);
});

test("an undeferred copy needs a closed, unheld owner, no handoff and a clean landing", async () => {
  const { id } = await create();
  const resolve = () => run({ action: "resolve", id }, maintainer);
  await denied(resolve(), /closed/iu);
  await run({ action: "handoff", id, to: visitor });
  session(owner, { closed: {} });
  await denied(resolve(), /handoff/iu);
  session(owner);
  await run({ action: "cancel", id });
  session(owner, { closed: {}, parkHold: { by: owner, seq: 1 } });
  await denied(resolve(), /held/iu);
  session(owner, { closed: {} });
  const tip = commit(checkout, "unique");
  await denied(resolve(), /merged/iu);
  git(repo, "merge", "--ff-only", tip);
  writeFileSync(`${checkout}/draft`, "dirty");
  await denied(resolve(), /merged/iu);
  rmSync(`${checkout}/draft`);
  db.run("INSERT INTO session_v2 (id,parent_id,title,directory,time_busy) VALUES ('ses_lane',?,?,?,1)", [
    owner,
    "Open lane",
    checkout,
  ]);
  await denied(resolve(), "Open lane (ses_lane)");
  db.run("UPDATE session_v2 SET time_idle=2 WHERE id='ses_lane'");
  await resolve();
  expect(existsSync(checkout)).toBe(false);
});

function covered() {
  mkdirSync(`${repo}/.git/info`, { recursive: true });
  writeFileSync(`${root}/shared-excludes`, "");
  symlinkSync(`${root}/shared-excludes`, `${repo}/.git/info/exclude`);
  expect(usesCleanup(repo)).toBe(true);
}

test("sweep refuses scratch, sensitive, occupied, secret-bearing, dirty and unmerged copies, then archives both", async () => {
  git(repo, "worktree", "add", "-q", "-b", branch, checkout);
  await denied(sweep(), /personal/iu);
  covered();
  await denied(sweep(visitor), /Maintainer/iu);
  writeFileSync(`${repo}/AGENTS.md`, "A sensitive repo");
  await denied(sweep(), /personal/iu);
  rmSync(`${repo}/AGENTS.md`);
  session(visitor, { park: {} }, checkout);
  await denied(sweep(), visitor);
  session(visitor);
  visit(visitor, true);
  await denied(sweep(), visitor);
  db.run("DELETE FROM kv");
  writeFileSync(`${checkout}/.env`, "private");
  await denied(sweep(), /sensitive/iu);
  rmSync(`${checkout}/.env`);
  writeFileSync(`${checkout}/feature`, "feature");
  await denied(sweep(), /merged/iu);
  const tip = commit(checkout, "feature");
  await denied(sweep(), /merged/iu);
  expect(copies(file)).toEqual([]);
  git(repo, "merge", "--ff-only", tip);
  await sweep();
  expect(existsSync(checkout)).toBe(false);
  expect(git(repo, "branch", "--list", branch)).toBe("");
  await restore(file, copies(file)[0].receipt!, `${root}/swept`);
  expect(readFileSync(`${root}/swept/feature`, "utf8")).toBe("feature");
});

test("sweep leaves an open or parked root's zero-commit checkout alone even after a fast-forward", async () => {
  covered();
  git(repo, "worktree", "add", "-q", "-b", branch, checkout);
  visit(visitor);
  await denied(sweep(), visitor);
  commit(repo, "advance");
  git(checkout, "merge", "--ff-only", "master");
  await denied(sweep(), visitor);
  session(visitor, { park: {} });
  await denied(sweep(), visitor);
  session(visitor, { closed: {} });
  await sweep();
  expect(existsSync(checkout)).toBe(false);
});

test("sweep waits for visiting roots between calls, including active lanes and running jobs", async () => {
  covered();
  git(repo, "worktree", "add", "-q", "-b", branch, checkout);
  const tip = commit(checkout, "feature");
  git(repo, "merge", "--ff-only", tip);
  visit(visitor);
  db.run("UPDATE session_v2 SET time_busy=1 WHERE id=?", [visitor]);
  await denied(sweep(), visitor);
  db.run("UPDATE session_v2 SET time_idle=2 WHERE id=?", [visitor]);
  db.run("INSERT INTO session_v2 (id,parent_id,directory,time_busy) VALUES ('ses_lane',?,?,1)", [visitor, repo]);
  await denied(sweep(), visitor);
  db.run("UPDATE session_v2 SET time_idle=2 WHERE id='ses_lane'");
  db.run("INSERT INTO job VALUES ('job',?,'running')", [visitor]);
  await denied(sweep(), visitor);
  db.run("UPDATE job SET status='done'");
  await sweep();
  expect(existsSync(checkout)).toBe(false);
});

test("sweep ignores only the Maintainer's own turn after a completed visit to a landed branch with commits", async () => {
  covered();
  git(repo, "worktree", "add", "-q", "-b", branch, checkout);
  db.run("UPDATE session_v2 SET time_busy=1,time_idle=0 WHERE id=?", [maintainer]);
  visit(maintainer);
  const active = `(${maintainer}) is still active`;
  await denied(sweep(), active);
  commit(repo, "advance");
  git(checkout, "merge", "--ff-only", "master");
  await denied(sweep(), active);

  git(repo, "merge", "--ff-only", commit(checkout, "feature"));
  db.run("UPDATE session_v2 SET directory=? WHERE id=?", [checkout, maintainer]);
  await denied(sweep(), `(${maintainer}) out of the checkout`);
  db.run("UPDATE session_v2 SET directory=? WHERE id=?", [repo, maintainer]);
  db.run("INSERT INTO job VALUES ('job',?,'running')", [maintainer]);
  await denied(sweep(), active);
  db.run("UPDATE job SET status='done'");
  db.run("INSERT INTO session_inbox VALUES ('input',?,'user','{}',1)", [maintainer]);
  await denied(sweep(), active);
  db.run("DELETE FROM session_inbox");
  db.run("UPDATE session_v2 SET time_compacting=1 WHERE id=?", [maintainer]);
  await denied(sweep(), active);
  db.run("UPDATE session_v2 SET time_compacting=NULL,time_suspended=1 WHERE id=?", [maintainer]);
  await denied(sweep(), active);
  db.run("UPDATE session_v2 SET time_suspended=NULL WHERE id=?", [maintainer]);
  db.run("INSERT INTO session_v2 (id,parent_id,directory,time_busy) VALUES ('ses_lane',?,?,1)", [maintainer, repo]);
  await denied(sweep(), active);
  db.run("UPDATE session_v2 SET time_idle=2 WHERE id='ses_lane'");

  visit(maintainer, true);
  await denied(sweep(), `(${maintainer}) has an unfinished call`);
  db.run("UPDATE session_message SET data=json_set(data,'$.content[0].state.status','completed')");
  visit(visitor);
  db.run("UPDATE session_v2 SET time_busy=1 WHERE id=?", [visitor]);
  visit(maintainer);
  await denied(sweep(), `(${visitor}) is still active`);
  db.run("DELETE FROM kv WHERE value ->> '$.session'=?", [visitor]);
  await sweep();
  expect(existsSync(checkout)).toBe(false);
  expect(git(repo, "branch", "--list", branch)).toBe("");
});

function blockArchive() {
  const store = `${vault(file)}/${digest([repo, stamp(`${repo}/.git`)])}.git`;
  mkdirSync(vault(file), { mode: 0o700, recursive: true });
  mkdirSync(store);
  chmodSync(store, 0o755);
  return store;
}

test("a failed sweep leaves no synthetic owner after discarding its incomplete archive", async () => {
  covered();
  git(repo, "worktree", "add", "-q", "-b", branch, checkout);
  const store = blockArchive();
  await denied(sweep(), /private directory/iu);
  expect(copies(file)).toEqual([]);
  chmodSync(store, 0o700);
  call.turn = () => {
    if (copies(file).length) visit(visitor);
  };
  await denied(sweep(), visitor);
  expect(copies(file)).toEqual([]);
  expect(existsSync(checkout)).toBe(true);
  call.turn = () => {};
  session(visitor, { closed: {} });
  await sweep();
  expect(existsSync(checkout)).toBe(false);
});

test("sweep can clear an unattached branch but cannot bypass an explicit keep", async () => {
  covered();
  const { id } = await create();
  await run({ action: "keep", id, what: "branch" });
  await denied(run({ action: "sweep", ...target() }, maintainer), /recorded/iu);
  await release(id);
  expect(git(repo, "branch", "--list", branch)).toContain(branch);
  await denied(run({ action: "sweep", repo, branch }, maintainer), /kept|recorded/iu);
  git(repo, "branch", "other");
  await run({ action: "sweep", repo, branch: "other" }, maintainer);
  expect(git(repo, "branch", "--list", "other")).toBe("");
});

test("Publish archives a replayed branch and checkout, preserving the original tip and reflog-only history", async () => {
  const { id } = await create();
  const earlier = commit(checkout, "work", "first");
  writeFileSync(`${checkout}/work`, "finished");
  git(checkout, "commit", "--amend", "-qam", "finished");
  const tip = git(checkout, "rev-parse", "HEAD");
  commit(repo, "moving");
  git(repo, "cherry-pick", tip);
  const landed = git(repo, "rev-parse", "HEAD");
  const result = await publish(tip);
  expect(result).toContain("Cleaned up topic and its worktree");
  expect(await publish(tip)).toBe(result);
  await locked(file, repo, async ([item], save) => {
    delete item.receipt;
    save(item);
  });
  expect(await publish(tip)).toContain("Cleaned up topic and its worktree");
  expect(await publish(earlier)).toContain("Left topic");
  expect(existsSync(checkout)).toBe(false);
  expect(git(repo, "branch", "--list", branch)).toBe("");
  expect(git(repo, "rev-parse", "HEAD")).toBe(landed);
  const dest = `${root}/restored`;
  await restore(file, id, dest);
  expect(git(dest, "rev-parse", "HEAD")).toBe(tip);
  expect(git(dest, "show", `${earlier}:work`)).toBe("first");
});

test("Publish cannot clear another open owner's copy and preserves its deferral on archive failure", async () => {
  const { id } = await create();
  const tip = commit(checkout, "shared");
  git(repo, "merge", "--ff-only", tip);
  await release(id, { to: maintainer });
  const prior = copies(file)[0].release;
  expect(await publish(tip, visitor)).toContain("Left topic");
  expect(existsSync(checkout)).toBe(true);
  const store = blockArchive();
  expect(await publish(tip)).toContain("private directory");
  expect(copies(file)[0].release).toEqual(prior);
  chmodSync(store, 0o700);
  session(owner, { closed: {} });
  expect(await publish(tip, visitor)).toContain("Cleaned up topic and its worktree");
});

test("Publish distinguishes kept branch from kept checkout and never fails an existing landing", async () => {
  const { id } = await create();
  const tip = commit(checkout, "new");
  expect(await publish(tip)).toContain("merged");
  git(repo, "merge", "--ff-only", tip);
  expect(await publish(base)).toContain("tip");
  writeFileSync(`${checkout}/draft`, "dirty");
  expect(await publish(tip)).toContain("dirty");
  rmSync(`${checkout}/draft`);
  await run({ action: "handoff", id, to: visitor });
  expect(await publish(tip)).toContain("handoff");
  await run({ action: "cancel", id });
  session(owner, { park: {} });
  expect(await publish(tip)).toContain("held");
  session(owner);
  session(visitor, {}, checkout);
  expect(await publish(tip)).toContain(visitor);
  session(visitor);
  await run({ action: "keep", id, what: "both" });
  expect(await publish(tip)).toContain("retained");
  expect(existsSync(checkout)).toBe(true);
  await run({ action: "unkeep", id, what: "checkout" });
  expect(await publish(tip)).toContain("kept");
  expect(existsSync(checkout)).toBe(false);
  expect(git(repo, "rev-parse", branch)).toBe(tip);
  expect(git(repo, "rev-parse", "master")).toBe(tip);
  expect(await publish(tip)).toContain("Cleaned up the worktree; kept topic");
});

test("a draft requires a matching Cleanup preview and restores the index, undo objects, edits and untracked bytes", async () => {
  const { id } = await create();
  commit(checkout, "tracked", "committed");
  writeFileSync(`${checkout}/tracked`, "stage");
  git(checkout, "add", "tracked");
  writeFileSync(`${checkout}/tracked`, "work");
  writeFileSync(`${checkout}/local`, "temporary");
  const blob = git(checkout, "hash-object", "-w", "local");
  await invoke(checkout, ["update-index", "--index-info"], `100644 ${blob} 2\tresolved\n`);
  writeFileSync(`${checkout}/resolved`, "resolution");
  git(checkout, "add", "resolved");
  const undo = git(checkout, "ls-files", "--resolve-undo");
  expect(undo).toContain(blob);
  writeFileSync(`${checkout}/local`, "unstaged\0bytes");
  await denied(release(id), /decision/iu);
  const reason = `Discard ${checkout} because this experiment failed.`;
  const input = {
    action: "release",
    id,
    snapshot: (await inspect(id)).snapshot,
    decision: "msg_decide",
    reason,
  } as const;
  message(input.decision, 1, [{ type: "text", text: reason }]);
  message(call.message, 2, [{ type: "tool", name: "cleanup", state: { status: "completed", input } }]);
  const { preview } = (await run(input)) as { preview: string };
  expect(preview).toStartWith("Cleanup: archive and remove");
  const apply = { action: "apply", id } as const;
  await denied(run(apply), /Cleanup tap/u);
  message("msg_offer", 3, []);
  const proof = { formID: Form.ID.make("frm_test"), flags: [], messageID: "msg_offer", summary: `${preview} changed` };
  call.selected = async () => proof;
  await denied(run(apply), /Cleanup tap/u);
  proof.summary = `Landed.\n${preview}`;
  await run(apply);
  const dest = `${root}/draft`;
  expect(existsSync(`${vault(file)}/${id}/original`)).toBe(false);
  await restore(file, id, dest);
  expect(git(dest, "show", ":tracked")).toBe("stage");
  expect(git(dest, "ls-files", "--resolve-undo")).toBe(undo);
  expect(git(dest, "cat-file", "blob", blob)).toBe("temporary");
  expect(readFileSync(`${dest}/tracked`, "utf8")).toBe("work");
  expect(readFileSync(`${dest}/local`, "utf8")).toBe("unstaged\0bytes");
});

test("registered legacy proof survives a replay and still requires the exact branch name", async () => {
  const ran = Date.now() - 5;
  git(repo, "worktree", "add", "-q", "-b", branch, checkout, "master");
  const creation = "msg_create";
  message(creation, 1, [
    {
      type: "tool",
      name: "shell",
      id: "add",
      time: { ran, completed: Date.now() },
      state: {
        status: "completed",
        input: { command: `git worktree add -q -b ${branch} ${checkout} master` },
        metadata: { status: "completed", exit: 0, truncated: false },
      },
    },
  ]);
  const tip = commit(checkout, "change");
  commit(repo, "other");
  git(repo, "cherry-pick", tip);
  const item = (await run({ action: "register", ...target(), creation, what: "both" })) as Copy;
  expect(item.legacy?.merged).toBe(true);
  await denied(release(item.id), /branch/iu);
  await release(item.id, { branch });
  expect(git(repo, "branch", "--list", branch)).toBe("");
});

test("daily is read-only and distinguishes open deferrals, closed owners, held copies, legacy paths and archive ids", async () => {
  const { id } = await create();
  await release(id, { to: maintainer });
  const other = (await run({ action: "create", repo, branch: "second", base })) as Copy;
  const kept = (await run({ action: "create", repo, branch: "third", base })) as Copy;
  await run({ action: "keep", id: kept.id, what: "branch" });
  const legacy = `${repo}/.worktrees/legacy`;
  session(visitor, { closed: {} }, legacy);
  mkdirSync(legacy);
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync("bun", [`${import.meta.dir}/cli.ts`, ...args], {
        encoding: "utf8",
        env: { ...process.env, OPENCODE_DB: file, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
      }),
    );
  const first = cli("daily");
  expect(first.waiting).toMatchObject([{ id }]);
  expect(first.kept).toMatchObject([{ id: kept.id }]);
  expect(first.legacy).toMatchObject([{ checkout: legacy }]);
  expect(typeof first.percent).toBe("number");
  expect(first.interrupted).toEqual([]);
  expect(first.review).toEqual([]);
  session(owner, { closed: {} });
  const before = readFileSync(`${vault(file)}/owners.db`);
  expect(cli("daily").waiting).toMatchObject([{ id }, { id: other.id }]);
  expect(readFileSync(`${vault(file)}/owners.db`)).toEqual(before);
  await run({ action: "resolve", id: other.id }, maintainer);
  expect(cli("review", repo, "second").archives).toMatchObject([{ id: other.id, removed: true }]);
  expect(cli("reconcile", other.id)).toMatchObject({ receipt: other.id });
  expect(cli("restore", other.id, `${root}/restored`)).toMatchObject({ tip: base, detached: true });
});
