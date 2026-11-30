import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

type Index = { readonly at: number; readonly names: Map<string, string[]>; readonly dirs: Set<string> };

/**
 * Returns a lookup that resolves a relative path to absolute candidates: the path under `dir` when it exists, else every file or directory in `dir`'s `git ls-files` listing whose trailing components match the path.
 * A path starting with `./` or `../` resolves only under `dir`, and each listing is reused for `ttl` milliseconds.
 */
export function finder(ttl = 5000) {
  const cache = new Map<string, Index>();
  const listing = (dir: string) => {
    let index = cache.get(dir);
    if (!index || Date.now() - index.at > ttl) {
      index = list(dir);
      cache.set(dir, index);
    }
    return index;
  };
  return (dir: string, path: string): string[] => {
    const rest = path.replace(/^(?:\.\.?\/)+/, "");
    const parts = rest.split("/");
    const folder = parts.at(-1) === "";
    if (folder) parts.pop();
    if (parts.some((part) => part === "" || part === "." || part === "..")) return [];
    if (existsSync(`${dir}/${path}`)) return [resolve(dir, path)];
    if (rest !== path) return [];
    const tail = parts.join("/");
    const { names, dirs } = listing(dir);
    return (names.get(parts.at(-1)!) ?? [])
      .filter((entry) => (entry === tail || entry.endsWith(`/${tail}`)) && (!folder || dirs.has(entry)))
      .map((entry) => resolve(dir, entry))
      .filter((entry) => existsSync(entry));
  };
}

function list(dir: string): Index {
  const out = spawnSync("git", ["-C", dir, "ls-files", "-z", "-co", "--exclude-standard", "--deduplicate"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1000,
    maxBuffer: 64 << 20,
  });
  const names = new Map<string, string[]>();
  const dirs = new Set<string>();
  const add = (entry: string) => {
    const name = entry.slice(entry.lastIndexOf("/") + 1);
    const same = names.get(name);
    if (same) same.push(entry);
    else names.set(name, [entry]);
  };
  const files = out.status === 0 ? out.stdout.split("\0") : [];
  for (const file of files) {
    if (!file) continue;
    add(file);
    for (let at = file.lastIndexOf("/"); at > 0; at = file.lastIndexOf("/", at - 1)) {
      const parent = file.slice(0, at);
      if (dirs.has(parent)) break;
      dirs.add(parent);
      add(parent);
    }
  }
  return { at: Date.now(), names, dirs };
}
