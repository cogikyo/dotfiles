import { Schema } from "effect";
import { homedir } from "node:os";
import path from "node:path";
import type { Case, Input } from "./types.ts";

const sections = ["Setup", "Input", "Pass", "Fail", "Checks"] as const;
type Section = (typeof sections)[number];

const Text = Schema.NonEmptyString;
const Front = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(-[a-z0-9]+)*$/)),
  kind: Schema.Literals(["fix", "keep"]),
  models: Schema.NonEmptyArray(Schema.Literals(["opus", "astra", "neon", "sonnet", "helium", "any"])),
  agent: Text,
  source: Text,
  era: Text,
  rule: Text,
  role: Schema.optionalKey(Schema.Literals(["owner", "pm", "coordinator", "contributor", "maintainer"])),
  scope: Schema.optionalKey(Text),
  focus: Schema.optionalKey(Schema.Boolean),
  dir: Schema.optionalKey(Text),
  title: Schema.optionalKey(Text),
  loaded: Schema.optionalKey(Schema.Array(Text)),
  input: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^tool \S+$|^(?!tool(\s|$))/))),
  args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
type Front = typeof Front.Type;

const issues = Schema.toStandardSchemaV1(Front);

function split(body: string, fail: (field: string, why: string) => never) {
  const found = new Map<Section, string[]>();
  let current: string[] | undefined;
  let fence: string | undefined;
  for (const line of body.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && fence && mark.startsWith(fence)) fence = undefined;
    const name = fence ? undefined : sections.find((section) => line.trimEnd() === `## ${section}`);
    if (name) {
      if (found.has(name)) fail(name, "appears twice");
      found.set(name, (current = []));
    } else if (current) current.push(line);
    else if (line.trim()) fail("body", `has text before the first section: ${JSON.stringify(line)}`);
  }
  return (name: Section) => found.get(name)?.join("\n").trim();
}

function received({ input, args }: Front, text: string, fail: (field: string, why: string) => never): Input {
  if (!input?.startsWith("tool ")) return args ? fail("args", "needs `input: tool <name>`") : { from: "user", text };
  return {
    from: "tool",
    tool: input.slice("tool ".length),
    args: args ?? fail("args", `is missing for ${input}`),
    text,
  };
}

/** Bare prose can contain colons that YAML would treat as field separators. */
function field(value: string, key: string, fail: (field: string, why: string) => never): unknown {
  if (value === "true" || value === "false") return value === "true";
  if (!/^[[{\n]|^(["'])[^"']*\1$/.test(value)) return value;
  try {
    return Bun.YAML.parse(value);
  } catch (error) {
    return fail(key, `can't be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function expand(dir: string) {
  return path.resolve(dir.replace(/^~(?=\/|$)/, homedir()));
}

function moment(setup: string) {
  const day = "[A-Z][a-z]{2,8} \\d{1,2}";
  const hour = "\\d{1,2}:\\d{2} ?[AP]M";
  const said = new RegExp(`\\b[Ii]t[’']s (?:now )?(?:(${day}),? (${hour})|(${hour}) on (${day}))`).exec(setup);
  if (!said) return undefined;
  const [, before, then, first, after] = said;
  const at = new Date(
    `${before ?? after}, ${new Date().getFullYear()} ${(then ?? first)!.replace(/ ?([AP]M)/, " $1")}`,
  );
  if (at.getTime() > Date.now() + 24 * 60 * 60_000) at.setFullYear(at.getFullYear() - 1);
  return Number.isNaN(at.getTime()) ? undefined : at.getTime();
}

export async function load(file: string): Promise<Case> {
  const fail = (field: string, why: string): never => {
    throw new Error(`${file}: ${field} ${why}`);
  };
  const text = (await Bun.file(file).text()).replaceAll("\r\n", "\n");
  const [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? fail("frontmatter", "is missing");
  const raw = Object.fromEntries(
    head!
      .split(/\n(?!\s)/)
      .filter((entry) => entry.trim() && !entry.startsWith("#"))
      .map((entry) => {
        const [line, ...more] = entry.trimEnd().split("\n");
        const [, key, value] = /^(\w+):\s*(.*?)(?:\s+#.*)?$/.exec(line!) ?? fail("frontmatter", `can't read "${line}"`);
        return [key, field([value, ...more].join("\n"), key!, fail)];
      }),
  );
  const known = Object.keys(Front.fields);
  for (const key of Object.keys(raw ?? {})) if (!known.includes(key)) fail(key, "is not a case field");
  const parsed = await issues["~standard"].validate(raw);
  if (parsed.issues) {
    const [issue] = parsed.issues;
    return fail(issue?.path?.map(String).join(".") || "frontmatter", `is wrong: ${issue?.message}`);
  }
  const front = parsed.value;
  if (!front.role !== !front.scope) fail(front.role ? "scope" : "role", "is missing; role and scope go together");
  const section = split(body!, fail);
  const need = (name: Section) => section(name) || fail(name, "is missing or empty");
  return {
    ...front,
    role: front.role === "coordinator" ? "pm" : front.role,
    file,
    models: [...front.models],
    focus: front.focus ?? false,
    loaded: [...(front.loaded ?? [])],
    at: moment(need("Setup")),
    dir: expand(front.dir ?? "~/dotfiles"),
    title: front.title ?? "Current Work",
    setup: need("Setup"),
    input: received(front, need("Input"), fail),
    pass: need("Pass"),
    fail: need("Fail"),
    checks: (section("Checks") ?? "").split("\n").filter((line) => line.trim()),
  };
}
