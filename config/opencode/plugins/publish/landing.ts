import { Effect } from "effect";
import { execFile } from "node:child_process";
import { realpath, symlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { home, within } from "../guard/paths.ts";
import { type Candidate, contains, master, moved, root, uneven } from "../guard/release.ts";
import type { Entry } from "./pending.ts";
import {
  type Attempt,
  attempt,
  type Failure,
  files,
  git,
  maxBuffer,
  names,
  reason,
  replay,
  restarts,
  short,
} from "./replay.ts";

const run = promisify(execFile);
const repo = { dir: root };
const store = path.join(root, ".git/objects");
const config = "config/opencode";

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
  return { onto, ...(yield* replay(local, onto, store, check)) };
});

async function dirty(signal: AbortSignal, { base, tip }: Candidate) {
  const touched = await files(signal, repo, "diff", "--no-ext-diff", "--no-renames", base, tip);
  const flags = ["--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored", "--ignore-submodules=none"];
  return (await git(signal, repo, ["--literal-pathspecs", "status", ...flags, "--", ...touched])).toString("latin1");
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
  const error = await git(signal, repo, ["merge", ...flags, next]).then(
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
