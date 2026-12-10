import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { asked } from "../question/asked.ts";
import type { Called, Content, Listed } from "./bridge.ts";
import type { Owner } from "./gate.ts";
import { sliceUtf8 } from "./history.ts";
import { gemini } from "./schema.ts";

export type Tool = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number];

export type Result = Awaited<ReturnType<Tool["execute"]>>;

export type Catalog = { direct: Map<string, Tool>; scripted: Map<string, Tool> | undefined };

type Rule = { readonly action: string; readonly resource: string; readonly effect: string };

const native = new Set(["shell", "read", "write", "edit", "patch"]);
const duplicate = "web_fetch";
const blanks = new Map([["subagent", ["model", "sessionID"]]]);
const bytes = 8 * 1024;

export async function catalog(ctx: Plugin.Context, owner: Owner, offered: ReadonlySet<string>): Promise<Catalog> {
  const { session, agent } = owner;
  if (!session || !agent) return { direct: new Map(), scripted: undefined };
  const [tools, info, found] = await Promise.all([
    ctx.tool.list(),
    ctx.session.get({ sessionID: session }),
    ctx.agent.get({ agentID: agent, location: { directory: owner.directory } }),
  ]);
  const rules: readonly Rule[] = [...found.data.permissions, ...(info.permissions ?? [])];
  const usable = tools.filter((tool) => !native.has(tool.id) && !disabled(tool.options?.permission ?? tool.id, rules));
  const scripted = offered.has("execute")
    ? usable.filter((tool) => tool.options?.codemode !== false && !offered.has(tool.id))
    : undefined;
  const direct = usable.filter(
    (tool) => tool.id !== duplicate && (offered.has(tool.id) || scripted?.includes(tool) === true),
  );
  return {
    direct: new Map(direct.map((tool) => [tool.id, tool])),
    scripted: scripted && new Map(scripted.map((tool) => [tool.id, tool])),
  };
}

export function listed(tool: Tool, description = tool.description): Listed | undefined {
  const inputSchema = gemini(tool.input);
  return inputSchema && { name: tool.id, description, inputSchema };
}

export function before(id: string, call: string, input: Record<string, unknown>) {
  if (id === "question") asked.add(call);
  const keys = blanks.get(id) ?? [];
  return Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== "" || !keys.includes(key)));
}

export async function decode(tool: Pick<Tool, "id" | "input">, input: Record<string, unknown>) {
  if (!Schema.isSchema(tool.input)) return { value: input };
  return Schema.decodeUnknownPromise(tool.input as Schema.Codec<unknown>)(input, { errors: "all" }).then(
    (value) => ({ value }),
    (error: unknown) => ({
      problem: `Invalid arguments for \`${tool.id}\`: ${error instanceof Error ? error.message : String(error)}`,
    }),
  );
}

export async function called(result: Result, file: string): Promise<Called> {
  const items =
    typeof result.content === "string"
      ? [{ type: "text" as const, text: result.content }]
      : result.content?.length
        ? result.content
        : [{ type: "text" as const, text: text(result.output) }];
  return { content: await spill(items.map(content), file) };
}

export function failed(reason: string): Called {
  return { content: [{ type: "text", text: reason }], isError: true };
}

export async function spill(items: Content[], file: string, limit = bytes, label = "output"): Promise<Content[]> {
  const full = items.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
  const total = Buffer.byteLength(full);
  if (total <= limit) return items;
  const error = await mkdir(path.dirname(file), { recursive: true })
    .then(() => writeFile(file, full))
    .then(
      () => undefined,
      (reason: unknown) => String(reason),
    );
  const note = (shown: number) =>
    error === undefined
      ? `[showing the first ${shown} of ${total} bytes; the full ${label} is in ${file}, so read the rest from there]`
      : `[showing the first ${shown} of ${total} bytes; saving the full ${label} to ${file} failed: ${error}]`;
  const cut = sliceUtf8(full, Math.max(0, limit - Buffer.byteLength(`\n${note(total)}`)));
  const end = cut.lastIndexOf("\n");
  const head = end > 0 ? cut.slice(0, end) : cut;
  const marker = note(Buffer.byteLength(head));
  const shown = head ? `${head}\n${marker}` : marker;
  return [{ type: "text", text: shown }, ...items.filter((item) => item.type !== "text")];
}

function content(item: NonNullable<Exclude<Result["content"], string>>[number]): Content {
  if (item.type === "text") return item;
  const data = item.mime.startsWith("image/") ? /^data:[^,]*;base64,(.*)$/s.exec(item.uri)?.[1] : undefined;
  if (data) return { type: "image", data, mimeType: item.mime };
  return { type: "text", text: `${item.name ?? "file"} (${item.mime}): ${item.uri}` };
}

function text(output: unknown) {
  return typeof output === "string" ? output : (JSON.stringify(output) ?? "");
}

function disabled(action: string, rules: readonly Rule[]) {
  const rule = rules.findLast((item) => match(action, item.action));
  return rule?.resource === "*" && rule.effect === "deny";
}

function match(input: string, pattern: string) {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "s").test(input);
}
