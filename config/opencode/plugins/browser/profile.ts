import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const root = path.join(homedir(), ".config/mozilla/firefox");
const template = path.join(root, "opencode-agent");
const runs = path.join(root, "opencode-agent-runs");

// Cullyn answers cards and types into runs on Lab, so no copy may carry a sign-in there.
const barred = "lab.cogikyo.com";

// Keep other cookies and site storage so copied profiles retain site sign-ins.
const skipped = new Set([
  "lock",
  ".parentlock",
  "logins.json",
  "logins-backup.json",
  "logins.db",
  "logins.db-shm",
  "logins.db-wal",
  "key4.db",
  "signedInUser.json",
  "weave",
  "synced-tabs.db",
  "synced-tabs.db-shm",
  "synced-tabs.db-wal",
  "sessionstore.jsonlz4",
  "sessionstore-backups",
  "sessionCheckpoints.json",
  "cache2",
  "startupCache",
  "thumbnails",
  "shader-cache",
  "safebrowsing",
  "crashes",
  "minidumps",
  "datareporting",
  "saved-telemetry-pings",
  "serviceworker.txt",
]);

/** Deletes Lab's rows, and rewrites the file so none of their bytes stay in it. */
function forget(file: string, table: string, column: string) {
  if (!existsSync(file)) return;
  const db = new Database(file, { readwrite: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return;
    db.query(`DELETE FROM ${table} WHERE ${column} LIKE ?`).run(`%${barred}%`);
    db.run("VACUUM");
    db.run("PRAGMA journal_mode=DELETE");
  } finally {
    db.close();
  }
}

export async function copy(sessionID: string) {
  if (!statSync(template, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  await mkdir(runs, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(runs, `${sessionID}-`));
  try {
    await cp(template, dir, {
      recursive: true,
      filter: (source) => {
        const inside = path.relative(template, source);
        return !skipped.has(inside) && !inside.includes(barred);
      },
    });
    forget(path.join(dir, "cookies.sqlite"), "moz_cookies", "host");
    forget(path.join(dir, "storage.sqlite"), "origin", "origin");
    await writeFile(path.join(dir, ".firefox-devtools-mcp"), "");
  } catch (error) {
    await remove(dir);
    throw error;
  }
  return dir;
}

async function held(dir: string) {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));
  const commands = await Promise.all(pids.map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")));
  return commands.some((command) => command.includes(dir));
}

async function released(dir: string, polls: number): Promise<void> {
  if (polls === 0 || !(await held(dir))) return;
  await Bun.sleep(250);
  return released(dir, polls - 1);
}

export async function remove(dir: string) {
  await released(dir, 120);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
