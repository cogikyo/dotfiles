import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = import.meta.dirname;
const routes = [/reset_rate_limit[s]/, /\/consum[e]/, /\bat_wal[l]\b/, /\bstarry_waterfal[l]\b/, /\bkind_fountai[n]\b/];
const method = /\bmetho[d]\s*:\s*([^\s,}]+)/g;
const posts: Record<string, string> = { "cursor.ts": '"POST"' };

const entries = await readdir(root, { recursive: true, withFileTypes: true });
const sources = await Promise.all(
  entries
    .filter((entry) => entry.isFile())
    .map(async (entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return { name: path.relative(root, file), text: await readFile(file, "utf8") };
    }),
);

const problems = sources.flatMap(({ name, text }) =>
  text.split("\n").flatMap((line, index) => {
    const at = `usage/${name}:${index + 1}`;
    const matched = routes.filter((route) => route.test(line)).map((route) => `${at}: matches ${route.source}`);
    const verbs = Array.from(line.matchAll(method), ([, verb]) => verb)
      .filter((verb) => verb !== '"GET"' && posts[name] !== verb)
      .map((verb) => `${at}: method ${verb}`);
    return matched.concat(verbs);
  }),
);

if (problems.length) {
  console.error(`usage plugin must stay read-only:\n${problems.join("\n")}`);
  process.exit(1);
}
