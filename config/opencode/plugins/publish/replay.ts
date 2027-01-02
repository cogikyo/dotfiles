import { Effect, Semaphore } from "effect";
import { execFile, type ExecFileException } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { home } from "../guard/paths.ts";
import { env, type Range } from "../guard/release.ts";
import { foreign, self } from "./owner.ts";

const LANDING = Symbol.for("opencode.publish.landing");
const host = globalThis as typeof globalThis & { [LANDING]?: Semaphore.Semaphore };
const line = (host[LANDING] ??= Semaphore.makeUnsafe(1));
export const turn = <A, E, R>(work: Effect.Effect<A, E, R>) => line.withPermit(work);

const run = promisify(execFile);
const rooms = path.join(home, ".cache/opencode-landing");
export const restarts = 3;
export const maxBuffer = 64 * 1024 * 1024;
export const clean = {
  HOME: home,
  PATH: "/usr/bin",
  LANG: "C.UTF-8",
  NO_COLOR: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
};

type Repo = { readonly dir: string; readonly store?: string };
export type Attempt = { readonly tip: string; readonly onto: string; readonly remark?: string };
export type Failure = ExecFileException & { readonly stdout?: string | Buffer; readonly stderr?: string | Buffer };
export class CheckFailure extends Error {}
export class RebaseNeeded extends Error {
  constructor(
    readonly onto: string,
    detail: string,
  ) {
    super(detail);
  }
}

export const recover = <A>(error: unknown, failed: (why: string) => A) =>
  error instanceof RebaseNeeded
    ? { state: "rebase" as const, onto: error.onto, detail: error.message }
    : failed(error instanceof Error ? reason(error) : String(error));

export const short = (commit: string) => commit.slice(0, 12);
export const names = (files: readonly string[]) =>
  files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
export const reason = ({ stderr, message }: Pick<Failure, "stderr" | "message">) =>
  (stderr?.toString().trim() || message).slice(0, 600);

export async function retryTests(test: () => Promise<string | undefined>) {
  const first = await test();
  if (!first) return;
  const second = await test();
  if (!second) return `The first test run ${first}; the second passed.`;
  const both = first === second ? `both test runs ${second}` : `the first test run ${first}; the second ${second}`;
  throw new CheckFailure(`On today's master, ${both}`);
}

export async function git(signal: AbortSignal, { dir, store }: Repo, args: readonly string[]) {
  const work = run("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
    env: store ? { ...env, GIT_OBJECT_DIRECTORY: store } : env,
    signal,
    timeout: 60_000,
    maxBuffer,
    encoding: "buffer",
  });
  work.child.stdin?.on("error", () => undefined).end();
  return (await work).stdout;
}

export const files = async (signal: AbortSignal, repo: Repo, ...args: string[]) =>
  (await git(signal, repo, [...args, "--name-only", "-z"])).toString().split("\0").filter(Boolean);

export async function touched(signal: AbortSignal, repo: Repo, { base, tip }: Range) {
  const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
  const net = await files(signal, repo, "diff", ...flags, base, tip);
  const changes = await files(
    signal,
    repo,
    "log",
    "--format=",
    "--no-notes",
    "--no-show-signature",
    "--diff-merges=first-parent",
    ...flags,
    `${base}..${tip}`,
  );
  return new Set([...net, ...changes]);
}

async function diff(signal: AbortSignal, repo: Repo, id: string, context: 0 | 3) {
  const flags = ["-p", `-U${context}`, "--full-index", "--no-prefix", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const text = (await git(signal, repo, ["diff-tree", "--no-commit-id", "--no-color", ...flags, id])).toString(
    "latin1",
  );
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

async function commits(signal: AbortSignal, repo: Repo, range: string) {
  const format = "--format=%H%x00%an%x00%ae%x00%ad%x00%B%x00";
  const flags = ["--reverse", "--topo-order", "--no-commit-header", "--date=raw", format];
  const fields = (await git(signal, repo, ["rev-list", ...flags, range])).toString("latin1").split("\0");
  return Array.from({ length: Math.floor(fields.length / 5) }, (_, index) => {
    const [id, ...words] = fields.slice(index * 5, index * 5 + 5);
    return { id: id.trim(), words: words.join("\0") };
  });
}

async function compare(signal: AbortSignal, repo: Repo, approved: string, { base, tip }: Range) {
  const [before, after] = await Promise.all([
    commits(signal, repo, approved),
    commits(signal, repo, `${base}..${tip}`),
  ]);
  if (before.length !== after.length)
    throw new Error(`${before.length} commits were approved, but ${after.length} would land.`);
  const nearby = new Set<string>();
  for (const [index, { id, words }] of before.entries()) {
    const next = after[index];
    if (words !== next.words) throw new Error(`${short(id)} would land with a different message or author.`);
    const differ = async (context: 0 | 3) => {
      const [was, now] = await Promise.all([id, next.id].map((commit) => diff(signal, repo, commit, context)));
      return [...new Set([...was.keys(), ...now.keys()])].filter((file) => was.get(file) !== now.get(file));
    };
    const around = await differ(3);
    if (!around.length) continue;
    const lines = new Set(await differ(0));
    const changed = around.filter((file) => lines.has(file));
    if (changed.length)
      throw new RebaseNeeded(base, `${short(id)} would land differently on today's master, in ${names(changed)}.`);
    for (const file of around) nearby.add(file);
  }
  if (nearby.size) return `The lines are the same, but the text around them changed in ${[...nearby].join(", ")}.`;
}

async function stuck(signal: AbortSignal, repo: Repo, onto: string, error: Failure) {
  if (signal.aborted || error.code !== 1) return error;
  const at = await git(signal, repo, ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"]).then(
    (id) => id.toString().trim(),
    () => undefined,
  );
  if (!at) return error;
  const unmerged = await files(signal, repo, "diff", "--diff-filter=U");
  if (unmerged.length)
    return new RebaseNeeded(onto, `${short(at)} conflicts with today's master in ${names(unmerged)}.`);
  if ((await files(signal, repo, "diff", "--cached")).length) return error;
  const paths = await files(signal, repo, "diff-tree", "-r", "--no-commit-id", at);
  return new RebaseNeeded(
    onto,
    `${short(at)} changes nothing on today's master${paths.length ? `, in ${names(paths)}` : ""}.`,
  );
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

export const attempt = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => error as Failure });

const room = attempt(async () => {
  const { pid, started } = self();
  if (!started) throw new Error("The server can't read its own start time, so it can't mark a checkout as its own.");
  await sweep();
  return mkdtemp(path.join(rooms, `${pid}_${started.replace(":", ".")}_`));
});

export const replay = (
  { base, tip }: Range,
  onto: string,
  store: string,
  check?: (signal: AbortSignal, dir: string) => Promise<string | undefined>,
) =>
  Effect.acquireUseRelease(
    room,
    (dir) =>
      attempt(async (signal) => {
        const repo = { dir, store };
        await git(signal, repo, ["init", "--quiet", "--template="]);
        await git(signal, repo, ["checkout", "--quiet", "--detach", onto === base ? tip : onto]);
        let next = tip;
        let nearby;
        if (onto !== base) {
          await git(signal, repo, ["cherry-pick", `${base}..${tip}`]).catch(async (error: Failure) => {
            throw await stuck(signal, repo, onto, error);
          });
          next = (await git(signal, repo, ["rev-parse", "HEAD"])).toString().trim();
          nearby = await compare(signal, repo, `${base}..${tip}`, { base: onto, tip: next });
        }
        const retried = await check?.(signal, dir).catch((error) => {
          if (onto !== base && error instanceof CheckFailure) throw new RebaseNeeded(onto, error.message);
          throw error;
        });
        return { next, remark: [retried, nearby].filter(Boolean).join(" ") };
      }),
    (dir) =>
      attempt(() => rm(dir, { recursive: true, force: true, maxRetries: 3 })).pipe(
        Effect.catchCause((cause) => Effect.logError("publish: landing checkout not removed", { dir, cause })),
      ),
  );
