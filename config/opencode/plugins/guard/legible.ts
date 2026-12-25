import path from "node:path";
import { expand, secrets, within } from "./paths.ts";
import { systemd } from "./policy.ts";
import { options } from "./shell.ts";
import { sudo } from "./sudo.ts";
import { real } from "./surfaces.ts";

const word = /(?!=)(?:~(?=\/))?(?:[\w@%+=:,./-]|'[^'\n]*'|"[^"$`\\\n]*")+/gu;
const simple = new RegExp(`^${word.source}(?: +${word.source})*$`, "u");
const wrappers = new Map([
  ["sudo", sudo],
  ["systemd-run", systemd],
]);
const programs =
  /^(?:(?:(?:GOCACHE|GOMODCACHE|XDG_CACHE_HOME)=\S*|GOFLAGS=-count=\d+) )*(?:find (?!-)|git (?:-C \S+ )?(?:commit|rebase) |go (?:build|clean|test|vet) |(?:killall|pgrep|pkill|rm|systemctl) )/u;
const indirect = / --?(?:exec|toolexec|vettool|ok|fi|pidf)| -[A-Za-z]*F|^p(?:grep|kill) (?:.* )?(?:-\w*v|--inv)/u;

export function legible(source: string, workdir: string) {
  if (!simple.test(source)) return false;
  let words = source.match(word)?.map((text) => text.replace(/'([^']*)'|"([^"]*)"/gu, "$1$2")) ?? [];
  for (let spec = wrappers.get(words[0]); spec; spec = wrappers.get(words[0])) {
    const { next, found } = options(words, 1, spec);
    if (found.some(({ value }) => value !== undefined)) return false;
    words = words.slice(next);
  }
  const line = words.join(" ");
  if (!programs.test(line) || indirect.test(line)) return false;
  const files = words.map((name) => path.resolve(workdir, expand(name))).flatMap((file) => [file, real(file)]);
  return !secrets().some((secret) => files.some((file) => within(secret, file) || within(file, secret)));
}
