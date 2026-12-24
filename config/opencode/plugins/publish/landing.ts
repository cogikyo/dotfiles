import { Effect, Semaphore } from "effect";
import { execFile, type ExecFileException } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { home, within } from "../guard/paths.ts";
import { type Candidate, contains, env, master, moved, root, uneven } from "../guard/release.ts";
import { foreign, self } from "./owner.ts";
import type { Entry } from "./pending.ts";

const LANDING = Symbol.for("opencode.publish.landing");
const host = globalThis as typeof globalThis & { [LANDING]?: Semaphore.Semaphore };
const line = (host[LANDING] ??= Semaphore.makeUnsafe(1));
export const turn = <A, E, R>(work: Effect.Effect<A, E, R>) => line.withPermit(work);

const run = promisify(execFile);
const store = path.join(root, ".git/objects");
const config = "config/opencode";
const rooms = path.join(home, ".cache/opencode-landing");
const restarts = 3;
const maxBuffer = 64 * 1024 * 1024;

const clean = {
  HOME: home,
  PATH: "/usr/bin",
  LANG: "C.UTF-8",
  NO_COLOR: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
};
const typecheck = { args: ["node_modules/typescript/bin/tsc", "-p", "."], limit: 60 };
const tests = { args: ["test", "--timeout=30000", "plugins"], limit: 240 };

type Outcome = { readonly state: "done" | "failed" | "unknown"; readonly note: string };
export type Attempt = { readonly tip: string; readonly remark?: string };
type Failure = ExecFileException & { readonly stdout?: string | Buffer; readonly stderr?: string | Buffer };

const short = (commit: string) => commit.slice(0, 12);
const names = (files: readonly string[]) =>
  files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
const reason = ({ stderr, message }: Failure) => (stderr?.toString().trim() || message).slice(0, 600);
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

export const drift = ({ local }: Entry) =>
  local
    ? Effect.tryPromise((signal) => moved(signal, local)).pipe(
        Effect.map((gone) => (gone ? ("refs" as const) : undefined)),
        Effect.orElseSucceed(() => "unknown" as const),
      )
    : Effect.succeed(undefined);

async function git(signal: AbortSignal, dir: string, args: readonly string[]) {
  const work = run("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
    env: dir === root ? env : { ...env, GIT_OBJECT_DIRECTORY: store },
    signal,
    timeout: 60_000,
    maxBuffer,
    encoding: "buffer",
  });
  work.child.stdin?.on("error", () => undefined).end();
  return (await work).stdout;
}

const files = async (signal: AbortSignal, dir: string, ...args: string[]) =>
  (await git(signal, dir, [...args, "--name-only", "-z"])).toString().split("\0").filter(Boolean);

async function diff(signal: AbortSignal, dir: string, id: string, context: 0 | 3) {
  const flags = ["-p", `-U${context}`, "--full-index", "--no-prefix", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const text = (await git(signal, dir, ["diff-tree", "--no-commit-id", "--no-color", ...flags, id])).toString("latin1");
  const found = new Map<string, string>();
  for (const part of `\n${text.replace(/\n$/u, "")}`.split("\ndiff --git ").slice(1)) {
    const [pair, ...rows] = part.split("\n");
    const file = pair.slice(0, (pair.length - 1) / 2);
    const kept = rows
      .filter((row, at) => !(row.startsWith("index ") && rows[at + 1]?.startsWith("--- ")))
      .filter((row) => !context || !row.startsWith("@@ "))
      .map((row) => row.replace(/^@@ -\S+ \+\S+ @@/u, "@@"));
    found.set(file, [found.get(file), ...kept].join("\n"));
  }
  return found;
}

async function commits(signal: AbortSignal, dir: string, range: string) {
  const format = "--format=%H%x00%an%x00%ae%x00%ad%x00%B%x00";
  const flags = ["--reverse", "--topo-order", "--no-commit-header", "--date=raw", format];
  const fields = (await git(signal, dir, ["rev-list", ...flags, range])).toString("latin1").split("\0");
  return Array.from({ length: Math.floor(fields.length / 5) }, (_, index) => {
    const [id, ...words] = fields.slice(index * 5, index * 5 + 5);
    return { id: id.trim(), words: words.join("\0") };
  });
}

async function compare(signal: AbortSignal, dir: string, approved: string, replayed: string) {
  const [before, after] = await Promise.all([commits(signal, dir, approved), commits(signal, dir, replayed)]);
  if (before.length !== after.length)
    throw new Error(`${before.length} commits were approved, but ${after.length} would land.`);
  const nearby = new Set<string>();
  for (const [index, { id, words }] of before.entries()) {
    const next = after[index];
    if (words !== next.words) throw new Error(`${short(id)} would land with a different message or author.`);
    const differ = async (context: 0 | 3) => {
      const [was, now] = await Promise.all([id, next.id].map((commit) => diff(signal, dir, commit, context)));
      return [...new Set([...was.keys(), ...now.keys()])].filter((file) => was.get(file) !== now.get(file));
    };
    const around = await differ(3);
    if (!around.length) continue;
    const lines = new Set(await differ(0));
    const changed = around.filter((file) => lines.has(file));
    if (changed.length) throw new Error(`${short(id)} would land differently on today's master, in ${names(changed)}.`);
    for (const file of around) nearby.add(file);
  }
  if (nearby.size) return `The lines are the same, but the text around them changed in ${[...nearby].join(", ")}.`;
}

async function stuck(signal: AbortSignal, dir: string, error: Failure) {
  const at = await git(signal, dir, ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"]).then(
    (id) => id.toString().trim(),
    () => undefined,
  );
  if (!at) return reason(error);
  const unmerged = await files(signal, dir, "diff", "--diff-filter=U");
  if (unmerged.length) return `${short(at)} conflicts with today's master in ${names(unmerged)}.`;
  if ((await files(signal, dir, "diff", "--cached")).length) return reason(error);
  const touched = await files(signal, dir, "diff-tree", "-r", "--no-commit-id", at);
  return `${short(at)} changes nothing on today's master${touched.length ? `, in ${names(touched)}` : ""}.`;
}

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
  if (wrong) throw new Error(`On today's master, the typecheck ${wrong}`);
  const first = await fault(signal, cwd, tests);
  if (!first) return;
  const second = await fault(signal, cwd, tests);
  if (!second) return `The first test run ${first}; the second passed.`;
  const both = first === second ? `both test runs ${second}` : `the first test run ${first}; the second ${second}`;
  throw new Error(`On today's master, ${both}`);
}

async function sweep() {
  await mkdir(rooms, { recursive: true, mode: 0o700 });
  const place = await lstat(rooms);
  if (!place.isDirectory() || place.uid !== process.getuid?.())
    throw new Error(`${rooms} is not a directory this user owns.`);
  for (const name of await readdir(rooms)) {
    const [, pid, boot, ticks] = /^(\d+)_([\da-f-]+)\.(\d+)_[\dA-Za-z]{6}$/u.exec(name) ?? [];
    if (!pid || foreign({ pid: Number(pid), started: `${boot}:${ticks}` })) continue;
    await rm(path.join(rooms, name), { recursive: true, force: true, maxRetries: 3 });
  }
}

export const tidy = turn(Effect.tryPromise(sweep));

const attempt = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => error as Failure });

const room = attempt(async () => {
  const { pid, started } = self();
  if (!started) throw new Error("The server can't read its own start time, so it can't mark a checkout as its own.");
  await sweep();
  return mkdtemp(path.join(rooms, `${pid}_${started.replace(":", ".")}_`));
});

const replay = ({ base, tip }: Candidate, onto: string) =>
  Effect.acquireUseRelease(
    room,
    (dir) =>
      attempt(async (signal) => {
        await git(signal, dir, ["init", "--quiet", "--template="]);
        await git(signal, dir, ["checkout", "--quiet", "--detach", onto]);
        await git(signal, dir, ["cherry-pick", `${base}..${tip}`]).catch(async (error: Failure) => {
          throw new Error(await stuck(signal, dir, error), { cause: error });
        });
        const next = (await git(signal, dir, ["rev-parse", "HEAD"])).toString().trim();
        const nearby = await compare(signal, dir, `${base}..${tip}`, `${onto}..${next}`);
        const retried = await check(signal, dir);
        return { next, remark: [nearby, retried].filter(Boolean).join(" ") };
      }),
    (dir) =>
      attempt(() => rm(dir, { recursive: true, force: true, maxRetries: 3 })).pipe(
        Effect.catchCause((cause) => Effect.logError("publish: landing checkout not removed", { dir, cause })),
      ),
  );

const prepare = Effect.fn("publish.prepare")(function* (local: Candidate, exact: boolean) {
  const onto = yield* attempt(async (signal) => {
    const head = await master(signal);
    if (await moved(signal, local)) throw new Error(`The ${local.branch} tip moved.`);
    if (head !== local.base && exact)
      throw new Error(
        "A plan's Go covers this only while master is at its base, and master moved. Offer it again for a card.",
      );
    if (!(await contains(signal, head, local.base)))
      throw new Error(`master was rewritten and no longer has ${short(local.base)}.`);
    const odd = await uneven(signal, local);
    if (odd) throw new Error(odd);
    return head;
  });
  if (onto === local.base) return { onto, next: local.tip, remark: undefined };
  return { onto, ...(yield* replay(local, onto)) };
});

async function dirty(signal: AbortSignal, { base, tip }: Candidate) {
  const touched = await files(signal, root, "diff", "--no-ext-diff", "--no-renames", base, tip);
  const flags = ["--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored", "--ignore-submodules=none"];
  return (await git(signal, root, ["--literal-pathspecs", "status", ...flags, "--", ...touched])).toString("latin1");
}

export async function settled(local: Candidate, { tip, remark }: Partial<Attempt>): Promise<Outcome> {
  if (!tip) return failed("The server stopped before master moved.");
  const signal = AbortSignal.timeout(60_000);
  const read = async () => {
    if (await contains(signal, await master(signal), tip)) return landed(local, tip);
    return (await dirty(signal, local)) ? partial(tip) : failed("The landing stopped before master moved.");
  };
  return noted(await read().catch(() => unread(tip)), remark);
}

async function forward(local: Candidate, onto: string, next: string): Promise<Outcome | undefined> {
  const signal = AbortSignal.timeout(90_000);
  const before = await dirty(signal, local);
  if ((await master(signal)) !== onto) return;
  const flags = ["--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-stat", "--quiet"];
  const error = await git(signal, root, ["merge", ...flags, next]).then(
    () => undefined,
    (cause: Failure) => cause,
  );
  try {
    const head = await master(signal);
    if (await contains(signal, head, next)) return landed(local, next);
    if (!error || before !== (await dirty(signal, local))) return partial(next);
    return head === onto ? failed(`Git refused the fast-forward: ${reason(error)}`) : undefined;
  } catch {
    return unread(next);
  }
}

export const land = Effect.fn("publish.land")(
  function* (
    local: Candidate,
    { exact, save }: { exact: boolean; save: (attempt: Attempt) => Effect.Effect<void, unknown> },
  ) {
    for (let tries = 0; tries <= restarts; tries++) {
      const { onto, next, remark } = yield* Effect.interruptible(prepare(local, exact));
      yield* save({ tip: next, ...(remark && { remark }) });
      const outcome = yield* attempt(() => forward(local, onto, next));
      if (outcome) return noted(outcome, remark);
    }
    return failed(`master moved again each time, ${restarts + 1} tries in a row.`);
  },
  Effect.catch((error) => Effect.succeed(failed(reason(error as Failure)))),
);
