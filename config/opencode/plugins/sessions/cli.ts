#!/usr/bin/env -S nice -n 19 bun --config=/dev/null --no-env-file --tsconfig-override=/dev/null
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { located } from "./path.ts";
import { readable, stream } from "./query.ts";

const usage = `Usage: opencode-db [--scan] [--timeout 2m] "<SELECT or WITH>" [value…]
Use - for SQL on stdin. Values bind to ? in order. Output: one JSON object per row.
Tables: ${readable} (kv: plugin storage only).
Only top-level sessions and terminals outside subagents can use --scan for full message and part scans.
Timeout: 2m by default, 10m max (ms, s, m).
For message dates, bound both ends of session_message.time_created (Unix ms).
Extracting the date from JSON skips the index. Join parts by message_id.
Example: opencode-db "SELECT count(*) FROM session_message WHERE time_created BETWEEN (unixepoch('now') - 3600) * 1000 AND unixepoch('now') * 1000"`;

export function duration(value: string) {
  const match = /^(\d+)(ms|s|m)$/u.exec(value);
  const ms = match && Number(match[1]) * (match[2] === "m" ? 60_000 : match[2] === "s" ? 1000 : 1);
  if (!ms || ms > 600_000) throw new Error("--timeout must be a positive duration up to 10m (ms, s, m)");
  return ms;
}

export async function timed<T>(ms: number, message: string, read: () => T) {
  const deadline = new Worker(new URL("./deadline.ts", import.meta.url), { workerData: { ms, message } });
  try {
    await once(deadline, "message");
    return read();
  } finally {
    await deadline.terminate();
  }
}

async function main(args: string[]) {
  if (!args.length || args[0] === "--help") return console.error(usage);
  let scan = false;
  let timeout = "2m";
  while (args[0]?.startsWith("--")) {
    const flag = args.shift();
    if (flag === "--scan") scan = true;
    else if (flag === "--timeout") timeout = args.shift() ?? "";
    else throw new Error(`unknown option ${flag}\n${usage}`);
  }
  const ms = duration(timeout);
  const source = args.shift();
  if (!source) throw new Error(usage);
  const sql = source === "-" ? await Bun.stdin.text() : source;
  await timed(ms, `opencode-db: timed out after ${timeout}; output is incomplete`, () =>
    stream(located("latest"), sql, args, scan),
  );
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`opencode-db: ${error instanceof Error ? error.message : String(error)}; output may be incomplete`);
    process.exitCode = 1;
  }
}
