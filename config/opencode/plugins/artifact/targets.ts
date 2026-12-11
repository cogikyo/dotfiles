import { Schema } from "effect";
import { homedir } from "node:os";
import path from "node:path";

export type Target = {
  readonly key: string;
  readonly kind: "ticket" | "site" | "url" | "file";
  readonly label: string;
};

const URLS = /https?:\/\/[^\s<>"'`()[\]{}|\\^]+/giu;
const TRAIL = /[.,;:!?*_~'"]+$/u;
const BOILERPLATE =
  /(?:^|\.)(?:opencode\.ai|w3\.org|example\.(?:com|org|net)|json-schema\.org|schema\.org)$|^schemas?\./u;
const LIVE = /(?:^|\.)(?:cogikyo\.com|cullyn\.dev|leadpier\.com)$/u;
const LOOPBACK = /^(?:localhost|127\.0\.0\.1)$/u;
const FORGES = new Set(["github.com", "git.linecode.dev"]);
const TICKET = /^\/([^/]+)\/([^/]+)\/(issues|pulls?)\/(\d+)/u;
const SHORT = /\bLeadPier\s*(?:\/management)?\s*#(\d+)\b|\bmanagement#(\d+)\b/giu;
const PATHS = /(?<![\w.:/~-])(~(?:\/[\w.@+-]+)+|\/(?:home|root|etc|srv|opt|mnt|var|usr|tmp)(?:\/[\w.@+-]+)+)\/?/gu;
const IGNORED = /^\/tmp\/opencode\/|\/node_modules(?:\/|$)|^\/(?:dev|proc|sys)\//u;
const SWEEP = 3;

const leadpier = (n: string, label = `LeadPier #${Number(n)}`): Target => ({
  key: `leadpier#${Number(n)}`,
  kind: "ticket",
  label,
});

export const webby = (target: Target) => target.kind !== "file";

function web(raw: string, loose: boolean): Target | undefined {
  const trimmed = raw.replace(TRAIL, "");
  if (!URL.canParse(trimmed)) return;
  const url = new URL(trimmed);
  const host = url.hostname.toLowerCase();
  const label = `${url.origin}${url.pathname}`.replace(/\/$/u, "");
  if (BOILERPLATE.test(host)) return;
  const ticket = FORGES.has(host) ? TICKET.exec(url.pathname) : null;
  if (ticket) {
    const [, owner, repo, type, n] = ticket;
    const slug = `${owner}/${repo}/${type}`.toLowerCase();
    if (host === "git.linecode.dev" && slug === "leadpier/management/issues") return leadpier(n, label);
    return { key: `${host}/${owner}/${repo}/${type}/${n}`.toLowerCase(), kind: "ticket", label };
  }
  if (LIVE.test(host) || (loose && LOOPBACK.test(host))) return { key: url.host.toLowerCase(), kind: "site", label };
  return loose
    ? { key: `${url.host.toLowerCase()}${url.pathname.replace(/\/$/u, "")}`, kind: "url", label }
    : undefined;
}

export function file(raw: string, base: string): Target | undefined {
  const expanded = raw.replace(TRAIL, "").replace(/^~(?=\/|$)/u, homedir());
  const resolved = path.resolve(base, expanded).replace(/(?<=.)\/$/u, "");
  if (IGNORED.test(resolved)) return;
  return { key: resolved, kind: "file", label: resolved };
}

export function extract(source: string, base: string, loose = false): Target[] {
  const urls = [...source.matchAll(URLS)].flatMap((found) => web(found[0], loose) ?? []);
  const rest = source.replace(URLS, " ");
  const paths = loose ? [...rest.matchAll(PATHS)].flatMap((found) => file(found[1], base) ?? []) : [];
  const tickets = [...rest.matchAll(SHORT)].map((found) => leadpier(found[1] ?? found[2]));
  return [...urls, ...tickets, ...paths];
}

export type Turn = {
  readonly targets: Map<string, Target>;
  sweep: boolean;
  files: boolean;
  wrote: boolean;
  launched: boolean;
  touched: boolean;
  nudged: boolean;
  compacting: boolean;
  readonly hosted: Set<string>;
};

export const turn = (): Turn => ({
  targets: new Map(),
  sweep: false,
  files: false,
  wrote: false,
  launched: false,
  touched: false,
  nudged: false,
  compacting: false,
  hosted: new Set(),
});

export function absorb(into: Turn, found: readonly Target[]) {
  const many = new Set(found.filter(webby).map((target) => target.key)).size >= SWEEP;
  if (many) into.sweep = true;
  for (const target of many ? found.filter((item) => !webby(item)) : found)
    if (!into.targets.has(target.key)) into.targets.set(target.key, target);
  if ([...into.targets.values()].filter(webby).length >= SWEEP) into.sweep = true;
}

const FILES = new Map([
  ["read", false],
  ["read_file", false],
  ["edit", true],
  ["edit_file", true],
  ["write", true],
  ["write_file", true],
]);
const UNSCANNED = new Set([...FILES.keys(), "patch", "grep", "glob", "artifact"]);
const SCANNED = new Set(["shell", "run_command", "subagent"]);

const Pathed = Schema.Struct({ path: Schema.optionalKey(Schema.String), Path: Schema.optionalKey(Schema.String) });
const Patched = Schema.Struct({ applied: Schema.Array(Schema.Struct({ target: Schema.String })) });
const Skill = Schema.Struct({ id: Schema.String });
const Named = Schema.Struct({ metadata: Schema.Struct({ name: Schema.String }) });

export type Result = { readonly content?: unknown; readonly output?: unknown; readonly metadata?: unknown };

export function words(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part: unknown) =>
      typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part
        ? [String(part.text)]
        : [],
    )
    .join("\n");
}

export type Call = { readonly tool: string; readonly input: unknown; readonly result: Result };

function touched({ tool, input, result }: Call, base: string): { files: Target[]; wrote: boolean } | undefined {
  const writes = FILES.get(tool);
  if (writes !== undefined && Schema.is(Pathed)(input)) {
    const raw = input.path ?? input.Path;
    const found = raw ? file(raw, base) : undefined;
    return { files: found ? [found] : [], wrote: writes };
  }
  if (tool === "patch" && Schema.is(Patched)(result.output))
    return { files: result.output.applied.flatMap(({ target }) => file(target, base) ?? []), wrote: true };
}

export function observe(into: Turn, call: Call, base: string) {
  const { tool, input, result } = call;
  const files = touched(call, base);
  if (files?.files.length) {
    absorb(into, files.files);
    into.files = true;
    into.wrote ||= files.wrote;
  }
  if (tool === "subagent") into.launched = true;
  if (!UNSCANNED.has(tool)) absorb(into, extract(JSON.stringify(input ?? null), base));
  if (SCANNED.has(tool)) absorb(into, extract(words(result.content), base));
}

export const regrouped = ({ tool, input, result }: Call) =>
  tool === "skill" &&
  ((Schema.is(Skill)(input) && input.id === "regroup") ||
    (Schema.is(Named)(result) && result.metadata.name === "regroup"));

export type Entry = { readonly name: string; readonly links: readonly string[] };

const CANON = /^LeadPier #(\d+)$/iu;

export function linked(links: readonly string[], base = "/") {
  return links.flatMap((link) => (/^https?:\/\//u.test(link) ? web(link, true) : file(link, base)) ?? []);
}

export const covers = (link: Target, target: Target) =>
  link.key === target.key || (link.kind === "file" && target.kind === "file" && target.key.startsWith(`${link.key}/`));

export function match(records: readonly Entry[], targets: readonly Target[]): string[] {
  const hits = records.flatMap((record) => {
    const canon = CANON.exec(record.name);
    const keys = [...linked(record.links), ...(canon ? [leadpier(canon[1])] : [])];
    const found = targets.filter((target) => keys.some((key) => covers(key, target)));
    return found.length ? [{ name: record.name, canon: canon !== null, found }] : [];
  });
  const owned = new Set(hits.flatMap((hit) => (hit.canon ? hit.found.map((target) => target.key) : [])));
  return hits
    .filter((hit) => hit.canon || hit.found.some((target) => !owned.has(target.key)))
    .toSorted((a, b) => Number(b.canon) - Number(a.canon))
    .slice(0, 3)
    .map((hit) => hit.name);
}
