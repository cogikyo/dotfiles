import { homedir } from "node:os";
import path from "node:path";

const data = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "opencode");
const releases = new Set(["latest", "dev", "beta", "next", "prod"]);

/** Mirrors packages/cli/src/database-path.ts so mail reads the host's selected database. */
export function located(channel: string) {
  const unsplit = ["1", "true"].includes(process.env.OPENCODE_DISABLE_CHANNEL_DB ?? "");
  const name =
    process.env.OPENCODE_DB ??
    (releases.has(channel) || unsplit ? "opencode.db" : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/gu, "-")}.db`);
  return name === ":memory:" ? name : path.resolve(data, name);
}
