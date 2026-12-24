import { readFile } from "node:fs/promises";
import path from "node:path";
import { within } from "../guard/paths.ts";
import { attended } from "../guard/policy.ts";

const own = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)cogikyo\//u;

export async function sensitive(dir: string, endpoint: string) {
  if (!own.test(endpoint) || attended.some((root) => within(dir, root))) return true;
  const rules = await readFile(path.join(dir, "AGENTS.md"), "utf8").catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? "" : undefined,
  );
  return rules === undefined || /\bsensitive repo/iu.test(rules.replace(/\bnot an? sensitive repo/giu, ""));
}
