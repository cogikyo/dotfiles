import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";

const Status = Schema.Literals(["running", "idle", "error", "interrupted"]);
const Stored = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  pool: Schema.String,
  sessionID: Schema.String,
  status: Status,
  startedAt: Schema.Number,
  finishedAt: Schema.optional(Schema.Number),
});

export type Run = typeof Stored.Type & { file: string };

const dir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "grok-bot");

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

export function readRuns(): Run[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const runs: Run[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (!Schema.is(Stored)(parsed)) continue;
    const status = parsed.status === "running" && !alive(parsed.pid) ? "interrupted" : parsed.status;
    runs.push({ ...parsed, status, file });
  }
  return runs.toSorted((left, right) => left.name.localeCompare(right.name) || left.pool.localeCompare(right.pool));
}

function same(left: readonly Run[], right: readonly Run[]) {
  return (
    left.length === right.length &&
    left.every((item, at) => {
      const other = right[at];
      return (
        item.file === other.file &&
        item.pid === other.pid &&
        item.name === other.name &&
        item.pool === other.pool &&
        item.sessionID === other.sessionID &&
        item.status === other.status
      );
    })
  );
}

export function watchRuns(onChange: (runs: readonly Run[]) => void) {
  let current: Run[] = [];
  const refresh = () => {
    const next = readRuns();
    if (same(current, next)) return;
    current = next;
    onChange(next);
  };

  try {
    mkdirSync(dir, { recursive: true });
  } catch {}
  current = readRuns();
  onChange(current);

  let watcher: ReturnType<typeof watch> | undefined;
  try {
    watcher = watch(dir, refresh);
    watcher.on("error", () => undefined);
  } catch {}
  const timer = setInterval(refresh, 2_000);

  return () => {
    watcher?.close();
    clearInterval(timer);
  };
}

export function dismiss(runs: readonly Run[]) {
  for (const run of runs) {
    if (run.status === "running") continue;
    try {
      rmSync(run.file, { force: true });
    } catch {}
  }
}

export function show(pool: string, fail: (message: string) => void) {
  const child = spawn("hyprd", ["grok-bot", pool], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk.toString()}`.slice(-1_024);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.once("error", (cause) => fail(cause.message));
  child.once("close", (code) => {
    if (code !== 0 && code !== null) fail(output.trim() || `hyprd exited ${code}`);
  });
}
