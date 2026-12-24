import path from "node:path";
import { argv, launches, remote, type Command, type Launch } from "./shell.ts";

export const postReason =
  "agents can't post to a forge on their own: this writes to GitHub or Gitea; offer the exact text as a `post` effect with `publish`, and it is sent once Cullyn approves it; reads are fine";
const metaReason = `${postReason}; label, assignee, milestone and project edits, and \`gt issue move\`, work when the command changes nothing else`;

const host =
  /\b(?:api|uploads)\.github\.com\b|\bgithub\.com\/graphql\b|\bgit\.(?:linecode\.dev|tdcl\.io)\b|\bgitea\.com\b|\bcodeberg\.org\b|\/api\/v1\/(?:repos|orgs|user|teams)\b|\/api\/v3\/repos\b/iu;
const writes = /^(?!(?:GET|HEAD|OPTIONS)$)/iu;
const verb = /["'`](?:POST|PUT|PATCH|DELETE)["'`]|\.(?:post|put|patch|delete)\s*\(|\bmutation\b/iu;
const breaks = /["'`,\s]+/u;
const calls =
  /\b(gh|gt|tea|fj|glab|hub)["'`,\s]+(?=(?:api|issues?|prs?|pulls?|comments?|reviews?|releases?|repos?|labels?|milestones?|gist|mr)["'`,\s])([^;|&\n)\]}]*)/giu;

const open = new Set(
  "activity admin-token attestation auth browse cache codespace commit completion config copilot cs doctor gpg-key help notification org-list ruleset run runner schema search secret skill ssh-key status upgrade variable version workflow".split(
    " ",
  ),
);
const reads = new Set(
  "list ls view show status diff checks checkout co download verify verify-asset clone set-default gitignore license field-list item-list search get history blame log".split(
    " ",
  ),
);
const forges = new Set(["gh", "gt", "tea", "fj", "glab", "hub"]);
const fetchers = new Set(["curl", "wget", "http", "https", "xh", "xhs", "curlie"]);
const interpreters = /^(?:python[\d.]*|node|bun|bunx|deno|ruby|perl|php|uv|uvx|npx|tsx|go)$/u;
const texts = new Set(
  "echo print printf grep egrep fgrep rg cat ls man tldr which whence type pacman head tail wc git jq sed awk test [ [[".split(
    " ",
  ),
);
const placed = new Set(["-R", "--repo", "--host", "--user", "--remote", "--cwd", "--hostname"]);
const meta = new Set([
  "--add-assignee",
  "--remove-assignee",
  "--set-assignees",
  "--add-label",
  "--remove-label",
  "--set-labels",
  "--add-project",
  "--remove-project",
  "-m",
  "--milestone",
  "--remove-milestone",
  ...placed,
]);

function operands(args: readonly string[], count: number) {
  const found: string[] = [];
  let at = 0;
  for (; at < args.length && found.length < count; at++) {
    if (placed.has(args[at])) at++;
    else if (!args[at].startsWith("-")) found.push(args[at]);
  }
  return { found, rest: args.slice(at) };
}

function given(args: readonly string[], short: string, longs: readonly string[], plain = "") {
  const values: string[] = [];
  for (const [at, arg] of args.entries()) {
    if (arg.startsWith("--")) {
      const [flag, value] = arg.split(/=(.*)/su);
      if (longs.includes(flag)) values.push(value ?? args[at + 1] ?? "");
      continue;
    }
    if (!/^-\w/u.test(arg)) continue;
    let from = 1;
    while (plain.includes(arg[from])) from++;
    if (arg[from] && short.includes(arg[from]))
      values.push(arg.slice(from + 1).replace(/^=/u, "") || args[at + 1] || "");
  }
  return values;
}

function request(args: readonly string[]) {
  const methods = given(args, "X", ["--method"], "i");
  const fields = given(args, "fF", ["--field", "--raw-field", "--input"], "i");
  if (args.some((arg) => /method-override/iu.test(arg))) return true;
  if (args.some((arg) => /^\/?(?:api\/)?graphql$/u.test(arg)))
    return args.some((arg) => /\bmutation\b|[$`]\(|^query=[$@]/iu.test(arg)) || given(args, "", ["--input"]).length > 0;
  return methods.length ? methods.some((method) => writes.test(method)) : fields.length > 0;
}

function client(name: string, args: readonly string[]) {
  const { found, rest } = operands(args, 1);
  const [group] = found;
  if (!group || open.has(group)) return;
  if (group === "api") return request(rest) ? postReason : undefined;
  const { found: inner, rest: tail } = operands(rest, 1);
  const [sub] = inner;
  if (!sub || reads.has(sub) || tail[0] === "--help" || tail[0] === "-h") return;
  if (name === "tea" && /^(?:i|issues?|pr|pulls?)$/u.test(group) && /^#?\d+$/u.test(sub)) return;
  if (name === "gt" && (sub === "comment" || sub === "review"))
    if (["list", "view", "comments"].includes(operands(tail, 1).found[0])) return;
  if (name === "gt" && group === "issue" && sub === "move") return;
  if (["gh", "gt"].includes(name) && (group === "issue" || group === "pr") && sub === "edit") {
    const flags = tail.filter((arg) => arg.startsWith("-")).map((arg) => arg.split("=")[0]);
    return flags.some((flag) => !placed.has(flag)) && flags.every((flag) => meta.has(flag)) ? undefined : metaReason;
  }
  return postReason;
}

function fetched(name: string, args: readonly string[]) {
  if (!args.some((arg) => host.test(arg))) return;
  const sends =
    name === "curl" || name === "curlie"
      ? given(args, "X", ["--request"], "sSfLkivgN").some((method) => writes.test(method)) ||
        (args.some((arg) => /^(?:-[sSfLkivgN]*[dFTK]|--(?:data|form|json|upload-file|url-query|config))/u.test(arg)) &&
          !args.some((arg) => arg === "-G" || arg === "--get"))
      : name === "wget"
        ? args.some((arg) => /^--(?:post|body)-|^--method=?(?!GET|HEAD)/iu.test(arg))
        : args.some((arg) => /^(?:POST|PUT|PATCH|DELETE)$/u.test(arg) || /^[\w[\]-]+:?=/u.test(arg));
  return sends ? postReason : undefined;
}

function posted([first, ...rest]: Command): string | undefined {
  const name = path.basename(first);
  const args = argv(rest);
  if (forges.has(name)) return client(name, args);
  if (fetchers.has(name)) return fetched(name, args);
  if (texts.has(name)) return;
  for (const [at, word] of args.entries()) {
    const inner = path.basename(word);
    const next = args[at + 1];
    if ((forges.has(inner) && /^[a-z]/u.test(next ?? "")) || fetchers.has(inner)) {
      const reason = posted([inner, ...args.slice(at + 1)]);
      if (reason) return reason;
    }
  }
}

function relayed({ command }: Launch) {
  return remote(command).flatMap((script) => launches(script, undefined, {}, false).map((launch) => launch.command));
}

const review = /(?:^|:)\+?refs\/(?:for|drafts|for-review)\//u;

export function posting(source: string, launched: readonly Launch[]) {
  const commands = [...launched.map(({ command }) => command), ...launched.flatMap(relayed)];
  for (const command of commands) {
    const reason = posted(command);
    if (reason) return reason;
    if (command[0] === "git" && command.some((word) => review.test(word)))
      return `pushing to \`refs/for/\` opens a pull request; ${postReason}`;
  }
  if (commands.some(([name]) => interpreters.test(path.basename(name))) && scripted(source)) return postReason;
}

export function scripted(code: string) {
  if (host.test(code) && verb.test(code)) return true;
  return [...code.matchAll(calls)].some(([, name, rest]) => !!client(name, rest.split(breaks).filter(Boolean)));
}

export const serverReason =
  "agents must not change anything through the OpenCode server API; a card, a prompt or an approval sent that way would pass for Cullyn's";

export function serverWrite(action: string, resources: readonly string[]) {
  return action === "shell" && resources.some((line) => /^opencode api (?!get |head )/iu.test(line));
}

export function forgeRequest(action: string, resources: readonly string[], metadata?: Record<string, unknown>) {
  if (action === "webfetch")
    return (
      resources.some((url) => host.test(url) || host.test(URL.parse(url)?.href ?? "")) &&
      /"method":\s*"(?!GET"|HEAD")/iu.test(JSON.stringify(metadata ?? {}))
    );
  if (action !== "shell") return false;
  const command = metadata?.command;
  return [...resources, ...(typeof command === "string" ? [command] : [])].some(
    (line) => !!posting(line, launches(line, undefined, {}, false)),
  );
}
