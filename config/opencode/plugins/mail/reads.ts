import { constants, lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { state } from "../run/state.ts";

const sites = [
  "plugin-other",
  "mail-side",
  "mail-store",
  "mail-receipts",
  "compact-history",
  "sessions-proof",
  "sessions-inventory",
  "sessions-recovery",
  "commons-keeper",
  "commons-board",
  "commons-store",
  "publish-history",
  "done-state",
  "workflow-consent",
  "snapshot-open",
  "snapshot-roots",
  "snapshot-people",
  "snapshot-marks",
] as const;
export type Site = (typeof sites)[number];
type Stats = { count: number; total: number; longest: number };
type Window = { total: number; sites: Partial<Record<Site, Stats>> };
type Recorder = { version: 1; window?: Window; writing: Promise<void>; full?: boolean };

const cutoff = Date.parse("2027-01-07T00:00:00Z");
const server =
  Bun.isMainThread &&
  path.basename(process.execPath) === "opencode" &&
  process.argv[2] === "serve" &&
  process.argv[3] === "--service";
const host = globalThis as typeof globalThis & { [key: symbol]: Recorder | undefined };
const recorder: Recorder = (host[Symbol.for("opencode.read-timer")] ??= { version: 1, writing: Promise.resolve() });

async function append(line: string) {
  if (recorder.full || Date.now() >= cutoff) return;
  const dir = path.join(state(), "opencode", "read-timer");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const folder = await lstat(dir);
  if (!folder.isDirectory() || folder.mode & 0o077) return;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
  const file = await open(path.join(dir, "reads.jsonl"), flags, 0o600);
  try {
    const { size, mode } = await file.stat();
    if (size + Buffer.byteLength(line) > 1_000_000) recorder.full = true;
    else if (!(mode & 0o077) && Date.now() < cutoff) await file.writeFile(line);
  } finally {
    await file.close();
  }
}

function begin(start: number): Window {
  const at = performance.now();
  const window: Window = { total: 0, sites: {} };
  setTimeout(() => {
    recorder.window = undefined;
    if (window.total < 250 || Date.now() >= cutoff) return;
    const ms = Math.round(performance.now() - at);
    const late = Math.max(0, ms - 1000);
    for (const stats of Object.values(window.sites)) {
      stats.total = Math.round(stats.total * 100) / 100;
      stats.longest = Math.round(stats.longest * 100) / 100;
    }
    const line = JSON.stringify({ pid: process.pid, start, ms, late, sites: window.sites });
    recorder.writing = recorder.writing.then(() => append(`${line}\n`)).catch(() => undefined);
  }, 1000).unref();
  return window;
}

export function timed<T>(site: Site, run: () => T): T {
  if (!server || recorder.version !== 1 || recorder.full || !sites.includes(site)) return run();
  const now = Date.now();
  if (now >= cutoff) return run();
  const window = (recorder.window ??= begin(now));
  const before = window.total;
  const start = performance.now();
  try {
    return run();
  } finally {
    const elapsed = performance.now() - start - (window.total - before);
    window.total += elapsed;
    const stats = (window.sites[site] ??= { count: 0, total: 0, longest: 0 });
    stats.count++;
    stats.total += elapsed;
    stats.longest = Math.max(stats.longest, elapsed);
  }
}
