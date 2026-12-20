import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";
import type { Called, Content, Listed } from "./bridge.ts";
import type { Owner } from "./gate.ts";
import { sliceUtf8, type Returned } from "./history.ts";
import { gemini } from "./schema.ts";

type Rule = { readonly action: string; readonly resource: string; readonly effect: string };
type ToolEntry = {
  readonly id: string;
  readonly description: string;
  readonly input: unknown;
  readonly options?: { readonly codemode?: boolean; readonly permission?: string };
};
type CatalogContext = {
  readonly tool: { readonly list: () => Promise<readonly ToolEntry[]> };
  readonly session: {
    readonly get: (input: { sessionID: string }) => Promise<{ readonly permissions?: readonly Rule[] }>;
  };
  readonly agent: {
    readonly get: (input: {
      agentID: string;
      location: { directory: string };
    }) => Promise<{ readonly data: { readonly permissions: readonly Rule[] } }>;
  };
};

const native = new Set(["read", "write", "edit", "patch"]);
const duplicate = "web_fetch";
const bytes = 8 * 1024;
const code = { type: "object", properties: { code: { type: "string" } }, required: ["code"] };

export async function catalog(
  ctx: CatalogContext,
  owner: Owner,
  offered: ReadonlySet<string>,
  described: ReadonlyMap<string, string>,
): Promise<Listed[]> {
  const { session, agent } = owner;
  if (!session || !agent) return [];
  const [tools, info, found] = await Promise.all([
    ctx.tool.list(),
    ctx.session.get({ sessionID: session }),
    ctx.agent.get({ agentID: agent, location: { directory: owner.directory } }),
  ]);
  const rules: readonly Rule[] = [...found.data.permissions, ...(info.permissions ?? [])];
  const scripted = offered.has("execute");
  const shown = tools.filter(
    (tool) =>
      !native.has(tool.id) &&
      (tool.id !== "shell" || agent === "collab") &&
      tool.id !== duplicate &&
      !disabled(tool.options?.permission ?? tool.id, rules) &&
      offered.has(tool.id),
  );
  const listed = shown.flatMap((tool) => {
    const inputSchema = gemini(tool.input);
    return inputSchema ? [{ name: tool.id, description: described.get(tool.id) ?? tool.description, inputSchema }] : [];
  });
  if (!scripted) return listed;
  return [...listed, { name: "execute", description: described.get("execute") ?? "", inputSchema: code }];
}

export async function reply(returned: Returned, added: readonly Content[], dir: string): Promise<Called> {
  const { content, isError } = await answer(returned, dir);
  if (added.length) content.push({ type: "text", text: "OpenCode added these messages while the call ran:" }, ...added);
  return isError ? { content, isError } : { content };
}

export async function late(results: readonly Returned[], dir: string): Promise<Content[]> {
  if (results.length === 0) return [];
  const answers = await Promise.all(
    results.map(async (result) => [
      { type: "text" as const, text: `[mcp_opencode_${result.name} result]` },
      ...(await answer(result, dir)).content,
    ]),
  );
  return [
    { type: "text", text: "These OpenCode tool calls finished after your previous turn ended:" },
    ...answers.flat(),
  ];
}

async function answer({ id, output }: Returned, dir: string): Promise<Called> {
  const name = /^[\w-]+$/.test(id) ? id : crypto.randomUUID();
  const content = await spill(parts(output), path.join(dir, `${name}.txt`));
  const error = output.type === "error-text" || output.type === "error-json" || output.type === "execution-denied";
  return error ? { content, isError: true } : { content };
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

function parts(output: LanguageModelV3ToolResultOutput): Content[] {
  switch (output.type) {
    case "text":
    case "error-text":
      return [{ type: "text", text: output.value }];
    case "json":
    case "error-json":
      return [{ type: "text", text: JSON.stringify(output.value) }];
    case "execution-denied":
      return [{ type: "text", text: output.reason ?? "The user declined this tool call" }];
    case "content":
      return output.value.map((item): Content => {
        if (item.type === "text") return { type: "text", text: item.text };
        if ((item.type === "image-data" || item.type === "file-data") && item.mediaType.startsWith("image/"))
          return { type: "image", data: item.data, mimeType: item.mediaType };
        if (item.type === "file-data") return { type: "text", text: `[${item.mediaType} file not shown]` };
        if (item.type === "image-url" || item.type === "file-url") return { type: "text", text: item.url };
        return { type: "text", text: `[${item.type} part not shown]` };
      });
  }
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
