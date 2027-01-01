import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = import.meta.dirname;
const named = [
  /reset[\W_]*rat[e][\W_]*limit/gi,
  /(?:redee[m]|us[e])[\W_]*(?:(?:sand|cursor)[\W_]*)?banked[\W_]*reset/gi,
  /\bconsum[e]\b/gi,
  /\bat[\W_]*wal[l]\b/gi,
  /\bstarry[\W_]*waterfal[l]\b/gi,
  /\bkind[\W_]*fountai[n]\b/gi,
  /\b(?:cur[l]|wge[t])\b/gi,
];
const verbs = /(["'`])(?:pos[t]|pu[t]|patc[h]|delet[e])\1/gi;
const options = /\bmetho[d]\b["'`\]]*\s*(?::\s*([^\s,})]+)|[,}])/gi;
const get = /^(["'`])ge[t]\1$/i;
const post = /^(["'`])pos[t]\1$/i;
const posters = new Set(["cursor.ts"]);

const entries = await readdir(root, { recursive: true, withFileTypes: true });
const sources = await Promise.all(
  entries
    .filter((entry) => entry.isFile())
    .map(async (entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return { name: path.relative(root, file), text: await readFile(file, "utf8") };
    }),
);

const problems = sources.flatMap(({ name, text }) => {
  const at = ({ index = 0 }: RegExpMatchArray) => `usage/${name}:${text.slice(0, index).split("\n").length}`;
  const allowed = (verb = "") => get.test(verb) || (posters.has(name) && post.test(verb));
  return named
    .flatMap((pattern) => Array.from(text.matchAll(pattern), (match) => `${at(match)}: matches ${pattern.source}`))
    .concat(
      Array.from(text.matchAll(verbs))
        .filter(([verb]) => !allowed(verb))
        .map((match) => `${at(match)}: verb ${match[0]}`),
      Array.from(text.matchAll(options))
        .filter(([, verb]) => !allowed(verb))
        .map((match) => `${at(match)}: method ${match[1] ?? "shorthand"}`),
    );
});

if (problems.length) {
  console.error(`usage plugin must stay read-only:\n${problems.join("\n")}`);
  process.exit(1);
}
