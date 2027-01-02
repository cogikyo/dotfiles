import { afterEach, beforeAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { cleanup } from "../../cleanup/tool.ts";
import { home } from "../../guard/paths.ts";
import { inspect } from "../../guard/policy.ts";
import { aim } from "../../guard/push.ts";
import { candidates, root, tracked } from "../../guard/release.ts";
import { cogikyo } from "../follow.ts";
import { replayStep } from "../offer.ts";
import { evaluate, pause } from "../rebase.ts";
import { progress, type Row } from "../set.ts";
import { landing, setup } from "./paused.ts";

if (!/^\/tmp\/opencode\/publish-rebase-[a-zA-Z0-9]{6}$/u.test(home) || process.env.TMPDIR !== home)
  throw new Error("Run through rebase.test.ts with a disposable HOME.");

const config = "config/opencode";
const code = `${config}/plugins/change.ts`;
const source = "export const action = 1;\n";
const update = "export const action = 2;\n";
const master = "export const action = 3;\n";
const hook = `${home}/.config/git/hooks/pre-push`;
const cog = `${home}/cogikyo`;
const remote = `${home}/remote`;
const checked = `${home}/checked`;
const signal = new AbortController().signal;
type Files = Record<string, string | null>;
type Host = ReturnType<typeof setup>;

function write(file: string, value: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}

beforeAll(() => {
  write(`${home}/.gitconfig`, "[user]\nname = Test\nemail = test@example.org\n");
  mkdirSync(dirname(hook), { recursive: true });
  symlinkSync(resolve(import.meta.dir, "../../../../git/hooks/pre-push"), hook);
});

afterEach(() => {
  for (const path of [root, cog, remote, checked])
    if (existsSync(path)) renameSync(path, `${path}-${crypto.randomUUID()}`);
});

function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
}

function commit(dir: string, files: Files, subject = "change") {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) unlinkSync(`${dir}/${file}`);
    else write(`${dir}/${file}`, text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", subject);
  return git(dir, "rev-parse", "HEAD");
}

function init(dir = root, initial?: Files) {
  mkdirSync(dir);
  git(dir, "init", "-q", "--template=", "-b", "master");
  const base = commit(dir, {
    ".gitignore": "node_modules\n.worktrees/\n",
    [code]: source,
    "guide.md": "before\n",
    [`${config}/tsconfig.json`]: JSON.stringify({
      compilerOptions: { noEmit: true, types: [], skipLibCheck: true },
      files: ["plugins/change.ts"],
    }),
    [`${config}/plugins/verify.test.ts`]: `import { test } from "bun:test"; test("isolation", async () => { await Bun.write(process.env.HOME + "/checked", process.cwd()); });`,
    ...initial,
  });
  symlinkSync(resolve(import.meta.dir, "../../../node_modules"), `${dir}/${config}/node_modules`);
  return base;
}

function topic(files: Files = { [code]: update }, newer: Files = { [code]: master }, dir = root, initial?: Files) {
  const base = init(dir, initial);
  git(dir, "switch", "-qc", "topic");
  const tip = commit(dir, files, "approved");
  git(dir, "switch", "-q", "master");
  const onto = commit(dir, newer, "new master");
  return { base, tip, onto, row: landing(base, tip) };
}

function rebase(...edits: Files[]) {
  git(root, "switch", "-qC", "topic", "master");
  for (const files of edits) commit(root, files);
  const tip = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-q", "master");
  return tip;
}

function push(dir: string, tip: string, base?: string): Row {
  git(home, "init", "--bare", "-q", "--template=", "-b", "master", remote);
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "origin", "master");
  const ref = "refs/heads/master";
  const target = aim(`${dir}/.git`, "origin", "master");
  const body = `Ship: Work\nUpdate master\n\nSteps:\n- ${base ? replayStep : "Push"}\n\nRisks: none known\n\nDetails:\n${dir} origin master ${tip}`;
  return {
    effect: { type: "push", target, body },
    item: { id: base ? "i1" : "i2", kind: "push", target: `${remote} ${ref}`, body, ask: false },
    push: { dir, target, remote: "origin", endpoint: remote, ref, commit: tip, ...(base && { base }) },
    state: "waiting",
  };
}

async function apply(h: Host, tip: string) {
  const done = h.nextNotice();
  expect((await h.submit(tip)).content).toContain("Running isolated checks");
  await done;
  await Effect.runPromise(h.sets.drive(h.root));
  return (await h.read()).rows[0];
}

test.each([
  ["conflict", { [code]: master }, "conflicts"],
  ["empty", { [code]: update }, "changes nothing"],
  ["rename", { [code]: null, "moved.ts": source }, "differently"],
  ["check", { [`${config}/tsconfig.json`]: "not valid" }, "typecheck"],
] as const)("new master %s pauses without spending a second approval", async (_, newer, why) => {
  const { row, onto, base, tip } = topic(undefined, newer);
  const h = setup();
  const ship = await h.start([row]);
  const paused = ship.rows[0].rebase!;
  expect(ship.rows[0].state, ship.rows[0].note).toBe("started");
  expect(paused).toMatchObject({ original: { base, tip, branch: "topic" }, onto, phase: "paused", attempts: 0 });
  expect(paused.reason).toContain(why);
  expect(paused.expiresAt - paused.pausedAt).toBe(1_800_000);
  expect(h.notices[0]).toContain(onto);
  expect(h.notices[0]).toContain("publish({ withdraw: true })");
  expect(git(root, "rev-parse", "HEAD")).toBe(onto);
});

test.each(["tip", "rewrite", "dirty", "dirty conflict", "empty commit"])(
  "%s errors fail without pausing",
  async (which) => {
    const { row, base, tip } = topic(undefined, which === "dirty conflict" ? undefined : { "master.md": "other\n" });
    if (which === "tip") git(root, "branch", "-f", "topic", "master");
    if (which === "rewrite") {
      const rewritten = git(root, "commit-tree", `${base}^{tree}`, "-m", "new root");
      git(root, "update-ref", "refs/heads/master", rewritten);
    }
    if (which.startsWith("dirty")) write(`${root}/${code}`, "local\n");
    let offered = row;
    if (which === "empty commit") {
      const empty = git(root, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "empty");
      git(root, "branch", "-f", "topic", empty);
      offered = landing(base, empty);
    }
    const ship = await setup().start([offered]);
    expect(ship.rows[0].state).toBe("failed");
    expect(ship.rows[0].rebase).toBeUndefined();
  },
);

test("a checked zero delta with a split commit pushes the landed range and cleans up the submitted worktree", async () => {
  const h = setup();
  h.db.run(`ALTER TABLE session_v2 ADD COLUMN time_compacting INTEGER;
    ALTER TABLE session_v2 ADD COLUMN doorbell INTEGER;
    ALTER TABLE kv ADD COLUMN time_updated INTEGER;
    CREATE TABLE job (id TEXT, session_id TEXT, status TEXT);`);
  const base = init();
  const checkout = `${root}/.worktrees/topic`;
  await cleanup(
    {
      owner: h.root,
      file: h.run.file,
      message: "create",
      turn: () => {},
      selected: async () => undefined,
      signoff: async () => {},
    },
    { action: "create", repo: root, branch: "topic", checkout, base },
  );
  const tip = commit(checkout, { [code]: update, "guide.md": "updated\n" });
  const bad = `${config}/tsconfig.json`;
  const valid = readFileSync(`${root}/${bad}`, "utf8");
  commit(root, { [bad]: "invalid" });
  const chained = push(root, tip);
  const ship = await h.start([landing(base, tip), chained]);
  expect(ship.rows[0].rebase?.reason, ship.rows[0].note).toContain("typecheck");
  const onto = commit(root, { [bad]: valid, "new.md": "new\n" });
  git(root, "push", "-q", "origin", "master");
  git(checkout, "rebase", "--no-rebase-merges", "master");
  git(checkout, "reset", "--soft", "master");
  git(checkout, "commit", "-qm", "code", "--", code);
  git(checkout, "commit", "-qm", "guide");
  const submitted = git(checkout, "rev-parse", "HEAD");
  const landed = await apply(h, submitted);
  expect(h.prompts).toHaveLength(0);
  expect(landed).toMatchObject({ state: "done", onto, tip: submitted });
  expect(landed.note).toContain(tip.slice(0, 12));
  expect(landed.note).toContain(submitted.slice(0, 12));
  expect(landed.note).toContain("matches Git's clean merge");
  expect(landed.note).toContain("Cleaned up");
  expect(existsSync(checkout)).toBeFalse();
  expect(readFileSync(checked, "utf8")).toStartWith(`${home}/.cache/opencode-landing/`);
  expect((await h.read()).rows[1].state).toBe("done");
  expect(git(remote, "rev-parse", "master")).toBe(submitted);
});

test("a nonzero conflict fix goes to the judge with the brief and net evidence, then passes isolated checks", async () => {
  const h = setup();
  const { row, onto } = topic(undefined, undefined, root, {
    [`${config}/plugins/verify.test.ts`]: `import { test } from "bun:test";
      test("retry fixture", async () => {
        const mark = Bun.file(process.env.HOME + "/checked");
        if (await mark.exists()) return;
        await Bun.write(mark, process.cwd());
        throw Error("first pass");
      });`,
  });
  await h.start([row]);
  const tip = rebase({ [code]: update });
  const landed = await apply(h, tip);
  expect(landed).toMatchObject({ state: "done", tip, onto });
  expect(landed.note).toContain("Adapted name");
  expect(landed.note).toContain("the second passed");
  expect(h.prompts).toHaveLength(1);
  for (const part of ["UNTRUSTED DATA", "new master", "rangeDiff", "net", "Updated the import", "Package: Branch"])
    expect(h.prompts[0]).toContain(part);
  expect(existsSync(checked)).toBeTrue();
});

test("squashing two commits cannot hide an unpushed master commit from the chained push", async () => {
  const h = setup();
  const base = init();
  git(root, "switch", "-qc", "topic");
  commit(root, { [code]: update });
  const original = commit(root, { "guide.md": "updated\n" });
  git(root, "switch", "-q", "master");
  const chained = push(root, original);
  const onto = commit(root, { [code]: master });
  await h.start([landing(base, original), chained]);
  const tip = rebase({ [code]: update, "guide.md": "updated\n" });
  expect((await apply(h, tip)).state).toBe("done");
  const result = (await h.read()).rows[1];
  expect(result.state).toBe("failed");
  expect(result.note).toContain(onto.slice(0, 12));
  expect(git(remote, "rev-parse", "master")).toBe(base);
});

test("even an accepted judgment cannot land an isolated typecheck failure on the submitted base", async () => {
  const h = setup();
  const { row, onto } = topic();
  await h.start([row]);
  const result = await apply(h, rebase({ [code]: "const bad: string = 1;\n" }));
  expect(result.state).toBe("failed");
  expect(result.note).toContain("typecheck");
  expect(git(root, "rev-parse", "HEAD")).toBe(onto);
});

test("master moving during judgment re-pauses against the immutable approval and spends one attempt", async () => {
  const h = setup();
  const { row, tip } = topic();
  const ship = await h.start([row]);
  let onto: string | undefined;
  Object.assign(h.run.ctx.experimental.generate, {
    text: () =>
      Effect.sync(() => {
        onto = commit(root, { [code]: "newer\n" });
        return { text: JSON.stringify({ verdict: "mechanical", summary: "Rename", reason: "No change" }) };
      }),
  });
  const result = await apply(h, rebase({ [code]: update }));
  expect(result.state).toBe("started");
  expect(result.rebase).toMatchObject({
    phase: "paused",
    onto,
    attempts: 1,
    expiresAt: ship.rows[0].rebase!.expiresAt,
  });
  expect(result.rebase?.original.tip).toBe(tip);
  expect(result.rebase?.submitted).toBeUndefined();
});

test("each rejection spends an attempt before evaluation and the last ends the set", async () => {
  const h = setup();
  const { row, onto } = topic();
  await h.start([row]);
  const tip = rebase({ [code]: update, "outside.txt": "other\n" });
  await rejects(h.submit(tip), /Outside the approved files.*2 rebase attempts/u);
  await rejects(h.submit(tip), /1 rebase attempt left/u);
  await rejects(h.submit(tip), /limit reached/u);
  const ship = await h.read();
  expect(ship.ended).toBeDefined();
  expect(ship.rows[0]).toMatchObject({ state: "failed", rebase: { attempts: 3 } });
  expect(git(root, "rev-parse", "HEAD")).toBe(onto);
  expect(h.prompts).toHaveLength(0);
});

test("follow-master pauses on conflict but still checks the exact submission when master changed only docs", async () => {
  const h = setup();
  mkdirSync(root);
  const { base, tip, onto } = topic({ "guide.md": "topic\n", [code]: update }, { "guide.md": "other\n" }, cog);
  const row = push(cog, tip, base);
  expect(row.push?.target).toBe(cogikyo);
  const ship = await h.start([row]);
  expect(ship.rows[0].rebase?.phase, ship.rows[0].note).toBe("paused");
  git(cog, "switch", "-qc", "fixed");
  const next = commit(cog, { "guide.md": "combined\n", [code]: update });
  const result = await apply(h, next);
  expect(result.state).toBe("failed");
  expect(result.note).toContain("cmds");
  expect(git(remote, "rev-parse", "master")).toBe(onto);
});

test("a real Go module passes isolated follow-master checks before the remote advances", async () => {
  mkdirSync(root);
  const file = "cmds/action.go";
  const go = (n: number) => `package action\nfunc Value() int { return ${n} }\n`;
  const initial = {
    "cmds/go.mod": "module example.org/action\n\ngo 1.23\n",
    [file]: go(1),
    "cmds/action_test.go": `package action
import ("os"; "testing")
func TestValue(t *testing.T) {
  if Value() != 2 { t.Fatal(Value()) }
  cwd, err := os.Getwd()
  if err != nil { t.Fatal(err) }
  if err := os.WriteFile(os.Getenv("HOME")+"/checked", []byte(cwd), 0600); err != nil { t.Fatal(err) }
}`,
  };
  const { base, tip, onto } = topic({ [file]: go(2) }, { [file]: go(3) }, cog, initial);
  const h = setup();
  const ship = await h.start([push(cog, tip, base)]);
  expect(ship.rows[0].rebase?.phase).toBe("paused");
  git(cog, "switch", "-qc", "fixed");
  const submitted = commit(cog, { [file]: go(2) });
  const row = await apply(h, submitted);
  expect(row.state, row.note).toBe("done");
  expect(row.onto).toBe(onto);
  expect(row.note).toContain("Adapted name");
  expect(readFileSync(checked, "utf8")).toStartWith(`${home}/.cache/opencode-landing/`);
  expect(git(remote, "rev-parse", "master")).toBe(submitted);
}, 60_000);

test("restart preserves retry and nearby-text remarks plus cleanup beyond the progress limit", async () => {
  const h = setup();
  const { row, onto } = topic();
  const ship = await h.start([row]);
  const tip = rebase({ [code]: update });
  git(root, "merge", "-q", "--ff-only", tip);
  const remark = `The first test run failed: ${"bad output ".repeat(32)}; the second passed. Nearby text changed.`;
  const submitted = { tip, base: onto, summary: "Adapted name" };
  const rebaseState = { ...ship.rows[0].rebase!, phase: "applying" as const, submitted, attempts: 1 };
  await h.save({ ...ship, rows: [{ ...row, state: "started", rebase: rebaseState, tip, onto, remark }] });
  await Effect.runPromise(h.sets.resume(h.root));
  const ended = await h.read();
  expect(ended.rows[0].note).toContain(remark);
  expect(ended.rows[0].note).toContain("Left topic in place:");
  expect(progress(ended).items[0].note).toHaveLength(300);
});

test.each(["remote", "branch", "force"])(
  "a mismatched %s cannot send the original dotfiles tip after rebasing",
  async (which) => {
    const h = setup();
    const { row, tip, onto } = topic();
    const chained = push(root, tip);
    const name = which === "remote" ? "other" : "origin";
    const branch = which === "branch" ? "topic" : "master";
    if (name !== "origin") git(root, "remote", "add", name, remote);
    const prepared = {
      ...chained.push!,
      remote: name,
      ref: `refs/heads/${branch}`,
      target: aim(`${root}/.git`, name, branch),
      ...(which === "force" && { old: onto }),
    };
    const started = await h.start([row, { ...chained, push: prepared }]);
    expect(started.rows[0].rebase?.phase).toBe("paused");
    expect((await apply(h, rebase({ [code]: update }))).state).toBe("done");
    const ended = await h.read();
    expect(ended.rows[1].state).toBe("failed");
    expect(ended.rows[1].note).toContain("origin master");
    expect(git(remote, "rev-parse", "master")).toBe(onto);
    expect(git(remote, "branch", "--list", "topic")).toBe("");
  },
);

test.each(["remote", "branch"])("a clean replay keeps ordinary push behavior for a different %s", async (which) => {
  const h = setup();
  const { row, tip } = topic(undefined, { "new.md": "master\n" });
  const chained = push(root, tip);
  const name = which === "remote" ? "other" : "origin";
  const branch = which === "branch" ? "topic" : "master";
  if (name !== "origin") git(root, "remote", "add", name, remote);
  const prepared = {
    ...chained.push!,
    remote: name,
    ref: `refs/heads/${branch}`,
    target: aim(`${root}/.git`, name, branch),
  };
  const ended = await h.start([row, { ...chained, push: prepared }]);
  expect(ended.rows[0].rebase).toBeUndefined();
  expect(ended.rows[0].tip).not.toBe(tip);
  expect(ended.rows[1].state).toBe("done");
  expect(git(remote, "rev-parse", branch)).toBe(branch === "master" ? ended.rows[0].tip! : tip);
});

test("guard blocks manual updates in the tracked main checkout and follows unknown shell locations", async () => {
  const { base, tip, onto } = topic();
  const next = rebase({ [code]: update });
  git(root, "branch", "alias", next);
  git(root, "branch", "approved", tip);
  git(root, "switch", "-qc", "other");
  const other = commit(root, { "other.md": "new\n" });
  git(root, "switch", "-q", "master");
  const copy = `${root}/.worktrees/topic`;
  git(root, "worktree", "add", "-q", copy, "topic");
  const unrelated = init(cog, { "cog.md": "cogikyo\n" });
  expect(unrelated).not.toBe(base);
  git(cog, "branch", "topic");
  const id = crypto.randomUUID();
  const blocked = (command: string) => Effect.runPromise(tracked(id, inspect(command, "collab", root).merges));
  const stdin = `update-ref --stdin <<< "update refs/heads/master ${next}"`;
  const main = [
    "git merge --ff-only topic",
    "git merge --ff-only other",
    `git merge --ff-only ${other}`,
    `git -C ${root}/${config} merge --ff-only ${base}`,
    `git cherry-pick ${next}`,
    `git cherry-pick -m 1 ${next}`,
    `git cherry-pick -s ${tip}`,
    `(cd ~/dotfiles && git cherry-pick ${onto}..${next})`,
    `git -C "$PWD" cherry-pick ${onto}..${next}`,
    `git -C "$PWD" cherry-pick ${onto}...${next}`,
    `git -C "$PWD" cherry-pick ${next}...${base}`,
    `git -C "$PWD" cherry-pick ${base} ${next}`,
    `git -C "$PWD" cherry-pick ${next}..topic`,
    `git update-ref -m change refs/heads/master ${next}`,
    `git update-ref HEAD ${other}`,
    `git -C .worktrees/topic update-ref refs/heads/master ${next}`,
    `git -C ${copy} update-ref master ${next}`,
    `git ${stdin}`,
    `git -C ${copy} ${stdin}`,
    `git -C "$PWD" ${stdin}`,
    `git -C "$PWD" update-ref HEAD`,
    `git -C "$PWD" update-ref refs/heads/master ${next}`,
    `(cd ~/dotfiles && git merge --ff-only ${next})`,
    `git -C "$PWD" merge --ff-only ${next.slice(0, 12)}`,
    `git -C "$PWD" merge --ff-only alias`,
    `git -C "$PWD" merge --ff-only ${other}`,
  ];
  const allowed = [
    `git -C ${copy} cherry-pick ${other}`,
    `git -C ${copy} cherry-pick ${tip}`,
    `git -C ${copy} cherry-pick approved`,
    `git -C ${copy} cherry-pick topic`,
    `git -C ${copy} cherry-pick ${onto}..${next}`,
    `git -C ${copy} update-ref HEAD ${tip}`,
    `git -C ${copy} merge --ff-only topic`,
    `git -C ${cog} merge --ff-only topic`,
    `git -C ${cog} cherry-pick ${unrelated}`,
    `git -C ${cog} update-ref refs/heads/master ${unrelated}`,
    `git -C ${cog} ${stdin}`,
    `(cd ~/cogikyo && git merge --ff-only ${unrelated})`,
    `git -C "$PWD" cherry-pick ${base}..${onto}`,
    `git -C "$PWD" merge --ff-only ${base}`,
    "git cherry-pick --abort",
    "git cherry-pick --quit",
    "git cherry-pick --continue",
    "git update-ref -d HEAD",
  ];
  candidates.set(id, { base, tip, branch: "topic", index: 0 });
  try {
    for (const command of main) expect(await blocked(command), command).toBeTrue();
    for (const command of allowed) expect(await blocked(command), command).toBeFalse();
  } finally {
    candidates.delete(id);
  }
  for (const command of main) expect(await blocked(command), command).toBeFalse();
});

test("a later restart checks the submitted range for a partial live checkout", async () => {
  const h = setup();
  const { row } = topic();
  const ship = await h.start([row]);
  const tip = rebase({ [code]: update, "cmds/go.sum": "out\n" });
  write(`${root}/cmds/go.sum`, "partial");
  const paused = ship.rows[0].rebase!;
  const submitted = { tip, base: paused.onto, summary: "Regenerated" };
  await h.save({
    ...ship,
    rows: [{ ...row, state: "started", tip, rebase: { ...paused, phase: "applying", submitted } }],
  });
  await Effect.runPromise(h.sets.resume(h.root));
  expect((await h.read()).rows[0].state).toBe("unknown");
});

async function gate(files?: Files, newer?: Files, initial?: Files) {
  const h = setup();
  const { row, onto, tip } = topic(files, newer, root, initial);
  const paused = await pause(signal, row, onto, "conflict");
  const submit = (id: string) =>
    Effect.runPromise(
      evaluate(h.run.ctx, row, paused, {
        item: "i1",
        tip: id,
        summary: "Adjusted for newer master",
      }),
    );
  return { ...h, submit, onto, tip, row };
}

test.each([
  `${config}/plugins/commons/rules.json`,
  `${config}/plugins/commons/rules.test.ts`,
  "config/git/hooks/pre-push",
  `${config}/opencode.json`,
  "docs/AGENTS.md",
  "package.json",
  "cmds/go.mod",
  "flake.nix",
])("%s requires identical net and per-commit patches", async (file) => {
  const approved = { [code]: update, [file]: "approved\n" };
  const h = await gate(approved);
  await rejects(h.submit(rebase({ ...approved, [file]: "changed\n" })), /Protected file changed/u);
  await rejects(
    h.submit(rebase({ ...approved, [file]: "transient\n" }, { [file]: "approved\n" })),
    /Protected file changed/u,
  );
  expect(h.prompts).toHaveLength(0);
  expect((await h.submit(rebase(approved))).summary).toBe("Adapted name");
});

test.each([
  ["cmds/go.mod", "cmds/go.sum"],
  [`${config}/package.json`, `${config}/bun.lock`],
])("%s permits only its paired lockfile with the unchanged approved manifest", async (manifest, lock) => {
  const files = { [code]: update, [manifest]: "approved\n" };
  const h = await gate(files, { [code]: master, [lock]: "master entries\n" });
  await rejects(h.submit(rebase({ ...files, [manifest]: "changed\n", [lock]: "new\n" })), /Protected file/u);
  expect((await h.submit(rebase({ ...files, [lock]: "master entries\nnew\n" }))).summary).toBe("Adapted name");
  expect(h.prompts[0]).toContain("unrelated packages");
});

test.each([false, true])(
  "a lockfile delta without any master overlap fails, even if already approved: %s",
  async (included) => {
    const lock = `${config}/bun.lock`;
    const approved = {
      [code]: update,
      [`${config}/package.json`]: "approved\n",
      ...(included && { [lock]: "approved entries\n" }),
    };
    const h = await gate(approved);
    await rejects(h.submit(rebase({ ...approved, [lock]: "different url and hash\n" })), /lockfile/iu);
    expect(h.prompts).toHaveLength(0);
  },
);

test("a binary introduced in an intermediate commit cannot disappear into a zero net delta", async () => {
  const h = await gate(undefined, { "other.md": "master\n" });
  const tip = rebase({ [code]: "\0\x01\x02binary fixture" }, { [code]: update });
  await rejects(h.submit(tip), /binary/iu);
  expect(h.prompts).toHaveLength(0);
});

test("repeated edits of one file need a judge even when the final tree is an exact match", async () => {
  const h = await gate(undefined, { "other.md": "master\n" });
  const tip = rebase({ [code]: "intermediate\n" }, { [code]: update });
  expect((await h.submit(tip)).summary).toBe("Adapted name");
  expect(h.prompts).toHaveLength(1);
});

test.each(["guide.md", `${config}/opencode.json`])(
  "equal commit counts do not hide intermediate drift in %s",
  async (file) => {
    const h = setup();
    const first = { [code]: update, [file]: "approved first\n" };
    const second = { [file]: "approved last\n" };
    const { base, onto } = topic(first, { "other.md": "master\n" });
    git(root, "switch", "-q", "topic");
    const row = landing(base, commit(root, second));
    git(root, "switch", "-q", "master");
    const paused = await pause(signal, row, onto, "check failed");
    const submit = (tip: string) =>
      Effect.runPromise(evaluate(h.run.ctx, row, paused, { item: "i1", tip, summary: "rebased" }));
    expect((await submit(rebase(first, second))).summary).toBe("matches Git's clean merge");
    const drift = submit(rebase({ ...first, [file]: "drift\n" }, second));
    if (file === "guide.md") expect((await drift).summary).toBe("Adapted name");
    else {
      await rejects(drift, /Protected file changed in an intermediate commit/u);
      expect(h.prompts).toHaveLength(0);
    }
  },
);

test("a clean manifest merge permits review of its paired lockfile without a master lockfile edit", async () => {
  const file = "cmds/go.mod";
  const initial = "module example.org/test\n\ngo 1.23\n\nrequire example.org/pkg v1.0.0\n";
  const approved = initial.replace("v1.0.0", "v1.1.0");
  const h = await gate(
    { [code]: update, [file]: approved },
    { [file]: initial.replace("/test", "/new") },
    { [file]: initial },
  );
  const tip = rebase({ [code]: update, [file]: approved.replace("/test", "/new"), "cmds/go.sum": "new entries\n" });
  expect((await h.submit(tip)).summary).toBe("Adapted name");
  expect(h.prompts).toHaveLength(1);
});

test("identical hunk context cannot relocate a protected edit to a different JSON block", async () => {
  const file = `${config}/opencode.json`;
  const block = (flag: boolean) => ({ a: 1, b: 2, c: 3, d: 4, flag, e: 5, f: 6, g: 7, h: 8 });
  const json = (safe: boolean, admin: boolean) => JSON.stringify({ safe: block(safe), admin: block(admin) }, null, 2);
  const h = await gate(
    { [code]: update, [file]: json(true, false) },
    { "new.md": "other\n" },
    { [file]: json(false, false) },
  );
  await rejects(h.submit(rebase({ [code]: update, [file]: json(false, true) })), /Protected file changed/u);
  expect(h.prompts).toHaveLength(0);
  expect((await h.submit(rebase({ [code]: update, [file]: json(true, false) }))).summary).toBe(
    "matches Git's clean merge",
  );
});

test("a conflicted merge with protected master overlap cannot be judged away", async () => {
  const file = `${config}/opencode.json`;
  const files = { [code]: update, [file]: "approved\n" };
  const h = await gate(files, { [code]: master, [file]: "master\n" });
  await rejects(h.submit(rebase(files)), /Protected file conflicted/u);
  expect(h.prompts).toHaveLength(0);
});

test.each(["symlink", "executable"])(
  "Markdown-only approval rejects a %s, even in an intermediate commit",
  async (mode) => {
    const h = await gate({ "added.md": "guide.md" });
    git(root, "switch", "-qC", "topic", "master");
    const file = `${root}/added.md`;
    if (mode === "symlink") symlinkSync("guide.md", file);
    else {
      write(file, "guide.md");
      chmodSync(file, 0o755);
    }
    const changed = commit(root, {});
    git(root, "switch", "-q", "master");
    await rejects(h.submit(changed), /Markdown/u);
    git(root, "switch", "-q", "topic");
    unlinkSync(file);
    const reverted = commit(root, { "added.md": "guide.md" });
    git(root, "switch", "-q", "master");
    await rejects(h.submit(reverted), /Markdown/u);
    expect(h.prompts).toHaveLength(0);
  },
);

test("unpaired lockfiles and transient extra files fail before judging", async () => {
  const h = await gate();
  for (const file of [`${config}/bun.lock`, "cmds/go.sum", "other.ts"])
    await rejects(
      h.submit(rebase({ [code]: update, [file]: "extra\n" }, { [file]: null })),
      /Outside the approved files/u,
    );
  expect(h.prompts).toHaveLength(0);
});

test("Markdown-only approval cannot become a plugin change", async () => {
  const h = await gate({ "guide.md": "approved\n" });
  await rejects(h.submit(rebase({ "guide.md": "approved\n", [code]: update })), /only covers Markdown/u);
});

test("a candidate containing private data fails the hook before the model sees it", async () => {
  const h = await gate();
  const text = `export const link = "?pwd=${crypto.randomUUID()}";\n`;
  await rejects(h.submit(rebase({ [code]: text })), /private data/u);
  expect(h.prompts).toHaveLength(0);
});

test("the privacy check excludes private-looking text already on the new master", async () => {
  const h = setup();
  const { row, onto } = topic(undefined, { "guide.md": `?pwd=${crypto.randomUUID()}\n` });
  const paused = await pause(signal, row, onto, "check failed");
  const tip = rebase({ [code]: update });
  const accepted = await Effect.runPromise(evaluate(h.run.ctx, row, paused, { item: "i1", tip, summary: "No delta" }));
  expect(accepted.summary).toBe("matches Git's clean merge");
});

test("a sensitive or forced follow push cannot pause, even with a replay step", async () => {
  mkdirSync(root);
  const { base, tip, onto } = topic(undefined, undefined, cog);
  const row = push(cog, tip, base);
  await rejects(pause(signal, { ...row, item: { ...row.item, ask: true } }, onto, "conflict"), /new approval/u);
  await rejects(pause(signal, { ...row, push: { ...row.push!, old: base } }, onto, "conflict"), /new approval/u);
});

test("oversized range-diffs are never sent for review", async () => {
  const h = await gate();
  for (const value of ["x".repeat(25 * 1024), "line\n".repeat(450)])
    await rejects(h.submit(rebase({ [code]: value })), /exceeds 400 lines/u);
  expect(h.prompts).toHaveLength(0);
});

test("reject a stale base, master itself, the wrong branch or excess commits", async () => {
  const h = await gate();
  await rejects(h.submit(h.tip), /Rebase onto/u);
  await rejects(h.submit(h.onto), /Rebase onto/u);
  const tip = rebase({ [code]: update });
  git(root, "branch", "-f", "topic", "master");
  await rejects(h.submit(tip), /tip moved/u);
  await rejects(h.submit(rebase({ [code]: "a" }, { [code]: "b" }, { [code]: "c" })), /approved count/u);
  expect(h.prompts).toHaveLength(0);
});
