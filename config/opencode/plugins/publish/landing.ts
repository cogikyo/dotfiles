import { Effect } from "effect";
import { execFile } from "node:child_process";
import { mkdtempDisposable, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Landing } from "../cleanup/landed.ts";
import { work as cleanup } from "../cleanup/tool.ts";
import { temp, within } from "../guard/paths.ts";
import { type Candidate, contains, env, master, moved, type Range, root, uneven } from "../guard/release.ts";
import type { Entry } from "./pending.ts";
import {
  type Attempt,
  attempt,
  CheckFailure,
  clean,
  type Failure,
  git,
  maxBuffer,
  names,
  reason,
  recover,
  replay,
  restarts,
  retryTests,
  short,
  touched,
} from "./replay.ts";

const run = promisify(execFile);
const repo = { dir: root };
const admin = path.join(root, ".git");
const store = path.join(admin, "objects");
const locks = ["index", "HEAD", "ORIG_HEAD", "refs/heads/master"].map((ref) => path.join(admin, `${ref}.lock`));
const quiet = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const config = "config/opencode";

const typecheck = { args: ["node_modules/typescript/bin/tsc", "-p", "."], limit: 60 };
const tests = { args: ["test", "--timeout=30000", "plugins"], limit: 240 };

type Outcome = { readonly state: "done" | "failed" | "unknown"; readonly note: string };
const failed = (why: string): Outcome => ({ state: "failed", note: `Nothing landed. ${why}` });
const unread = (next: string): Outcome => ({
  state: "unknown",
  note: `Could not read master. Check whether it has ${next} before landing again.`,
});
const partial = (next: string): Outcome => ({
  state: "unknown",
  note: `master doesn't have ${next}, but some of its files changed in ~/dotfiles. Check them before landing again.`,
});
const noted = (outcome: Outcome, remark?: string): Outcome =>
  remark ? { ...outcome, note: `${outcome.note} ${remark}` } : outcome;
const landed = ({ tip }: Candidate, next: string): Outcome => ({
  state: "done",
  note:
    next === tip
      ? `master has ${tip}, the approved commit.`
      : `master has ${next}, the approved ${tip} replayed on newer commits.`,
});

export async function afterLanding(landing: Omit<Landing, "cancelled">, signal: AbortSignal) {
  try {
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    const note = await cleanup({ ...landing, cancelled }, signal);
    if (typeof note !== "string") throw new Error("No cleanup result.");
    return note;
  } catch (error) {
    return `Left ${landing.branch} in place: ${error instanceof Error ? error.message : "Cleanup failed."}`;
  }
}

export const drift = ({ local }: Entry) =>
  local
    ? Effect.tryPromise((signal) => moved(signal, local)).pipe(
        Effect.map((gone) => (gone ? ("refs" as const) : undefined)),
        Effect.orElseSucceed(() => "unknown" as const),
      )
    : Effect.succeed(undefined);

function blame(output: string) {
  const [results] = output.split(/^\d+ tests? failed:$/mu);
  const found = new Set<string>();
  let file = "";
  let first = "";
  for (const row of results.split("\n")) {
    file = /^(plugins\/\S+):$/u.exec(row)?.[1] ?? file;
    const [, typed, error] = /^(\S+)\(\d+,\d+\): (error .+)$/u.exec(row) ?? [];
    const test = /^\(fail\) (.+?)(?: \[[\d.]+ms\])?$/u.exec(row)?.[1];
    if (!error && !test) continue;
    found.add(typed ?? file);
    first ||= error ?? test!;
  }
  const where = found.size ? ` in ${names([...found])}` : "";
  return `failed${where}: ${(first || output.trim()).slice(-300)}`;
}

async function fault(signal: AbortSignal, cwd: string, { args, limit }: typeof tests) {
  try {
    await run("timeout", ["--kill-after=5s", `${limit}s`, "bun", ...args], { cwd, env: clean, signal, maxBuffer });
  } catch (error) {
    if (signal.aborted) throw error;
    const { code, stdout, stderr } = error as Failure;
    return code === 124 || code === 137 ? `didn't finish within ${limit} seconds` : blame([stdout, stderr].join("\n"));
  }
}

async function check(signal: AbortSignal, dir: string) {
  const cwd = path.join(dir, config);
  for (const place of [cwd, path.join(cwd, "plugins")])
    if (!within(await realpath(place), await realpath(dir)))
      throw new Error(`${path.relative(dir, place)} is a link that leaves the checkout.`);
  await symlink(path.join(root, config, "node_modules"), path.join(cwd, "node_modules"));
  const wrong = await fault(signal, cwd, typecheck);
  if (wrong) throw new CheckFailure(`On today's master, the typecheck ${wrong}`);
  return retryTests(() => fault(signal, cwd, tests));
}

const prepare = Effect.fn("publish.prepare")(function* (original: Candidate, submitted?: Range) {
  const local = { ...original, ...submitted };
  const onto = yield* attempt(async (signal) => {
    const head = await master(signal);
    if (await moved(signal, local)) throw new Error(`The ${local.branch} tip moved.`);
    if (!(await contains(signal, head, local.base)))
      throw new Error(`master was rewritten and no longer has ${short(local.base)}.`);
    const odd = await uneven(signal, local);
    if (odd) throw new Error(odd);
    if (await dirty(signal, original, submitted))
      throw new Error("The files to land have local changes in ~/dotfiles.");
    return head;
  });
  if (!submitted && onto === local.base) return { onto, next: local.tip, remark: undefined };
  return { onto, ...(yield* replay(local, onto, store, check)) };
});

async function dirty(signal: AbortSignal, local: Candidate, submitted?: Range) {
  const paths = await touched(signal, repo, local);
  if (submitted) for (const file of await touched(signal, repo, submitted)) paths.add(file);
  const flags = ["--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored", "--ignore-submodules=none"];
  return (await git(signal, repo, ["--literal-pathspecs", "status", ...flags, "--", ...paths])).toString("latin1");
}

export async function settled(
  local: Candidate,
  { tip, remark }: Partial<Attempt>,
  submitted?: Range,
): Promise<Outcome> {
  if (!tip) return failed("The server stopped before master moved.");
  const signal = AbortSignal.timeout(60_000);
  const read = async () => {
    if (await contains(signal, await master(signal), tip)) return landed(local, tip);
    return (await dirty(signal, local, submitted)) ? partial(tip) : failed("The landing stopped before master moved.");
  };
  return noted(await read().catch(() => unread(tip)), remark);
}

async function merge(signal: AbortSignal, dir: string, onto: string, next: string) {
  if ((await master(signal)) !== onto) throw new Error("master moved.");
  const pending = (await readdir(admin)).find((name) => name === "MERGE_HEAD" || name === "CHERRY_PICK_HEAD");
  if (pending) throw new Error(`Finish the operation in progress first (${pending}).`);
  const flags = ["--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-stat", "--quiet"];
  const work = run("git", [...quiet, "merge", ...flags, next], {
    cwd: root,
    env: {
      ...env,
      GIT_DIR: dir,
      GIT_COMMON_DIR: admin,
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: path.join(admin, "index"),
    },
    signal,
    timeout: 60_000,
    maxBuffer,
  });
  work.child.stdin?.on("error", () => undefined).end();
  await work;
}

async function advance(signal: AbortSignal, onto: string, next: string) {
  await using dir = await mkdtempDisposable(path.join(temp, "landing-"));
  await writeFile(path.join(dir.path, "HEAD"), `${onto}\n`);
  const args = [...quiet, "update-ref", "--stdin", "-m", `merge ${next}: Fast-forward`];
  const refs = run("git", args, { cwd: root, env, signal });
  const { stdin, stdout } = refs.child;
  const apply = async () => {
    const lines = createInterface({ input: stdout! });
    stdin!.on("error", () => undefined);
    stdin!.write(`start\nupdate HEAD ${next} ${onto}\noption no-deref\nupdate ORIG_HEAD ${onto}\nprepare\n`);
    for await (const line of lines) {
      if (line !== "prepare: ok") continue;
      try {
        await merge(signal, dir.path, onto, next);
      } catch (error) {
        stdin!.end("abort\n");
        throw error;
      }
      stdin!.end("commit\n");
    }
  };
  const [transaction, checkout] = await Promise.allSettled([refs, apply()]);
  if (checkout.status === "rejected") throw checkout.reason;
  if (transaction.status === "rejected") throw transaction.reason;
}

async function forward(local: Candidate, onto: string, next: string, submitted?: Range): Promise<Outcome | undefined> {
  const signal = AbortSignal.timeout(90_000);
  const before = await dirty(signal, local, submitted);
  if (submitted && (await moved(signal, { ...local, ...submitted }))) return failed(`The ${local.branch} tip moved.`);
  if (!(await contains(signal, next, onto))) return failed("Not a fast-forward.");
  const tryLock = async (wait: number): Promise<Outcome | undefined> => {
    const error = await advance(signal, onto, next).then(
      () => undefined,
      (cause: Failure) => cause,
    );
    try {
      const head = await master(signal);
      if (await contains(signal, head, next)) return landed(local, next);
      if (!error || before !== (await dirty(signal, local, submitted))) return partial(next);
      if (head !== onto) return;
      if (wait > 800 || !locks.some((lock) => error.stderr?.includes(lock)))
        return failed(`Git refused the fast-forward: ${reason(error)}`);
      await delay(wait, undefined, { signal });
      return tryLock(wait * 2);
    } catch {
      return unread(next);
    }
  };
  return tryLock(50);
}

export const land = Effect.fn("publish.land")(
  function* (local: Candidate, save: (attempt?: Attempt) => Effect.Effect<void, unknown>, submitted?: Range) {
    for (let tries = 0; tries <= restarts; tries++) {
      if (tries) yield* save();
      const { onto, next, remark } = yield* Effect.interruptible(prepare(local, submitted));
      yield* save({ tip: next, onto, ...(remark && { remark }) });
      const outcome = yield* attempt(() => forward(local, onto, next, submitted));
      if (outcome) return noted(outcome, remark);
    }
    return failed(`master moved again each time, ${restarts + 1} tries in a row.`);
  },
  Effect.catch((error) => Effect.succeed(recover(error, failed))),
);
