import { CodeMode, Extension, Host, Tool as Callable } from "@opencode/codemode";
import type { Plugin } from "@opencode/plugin";
import { Effect, Schema } from "effect";
import { json } from "./schema.ts";
import type { Result, Tool } from "./tools.ts";

type Context = Parameters<Tool["execute"]>[1];

type Request = Parameters<Plugin.Context["permission"]["assert"]>[0];

type Row = { tool: string; input: unknown; status: "running" | "completed" | "error" };

type Init = {
  readonly method?: string;
  readonly headers?: Record<string, string> | Array<[string, string]>;
  readonly body?: string | Uint8Array<ArrayBuffer> | URLSearchParams | Blob | null;
  readonly redirect?: "follow" | "manual" | "error";
};

export type Gatekeeper = {
  call: (
    id: string,
    tool: Tool,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ result: Result } | { problem: string }>;
  assert: (request: Request, signal: AbortSignal) => Promise<void>;
};

export const parameters = { type: "object", properties: { code: { type: "string" } }, required: ["code"] };

const Input = Schema.Struct({ code: Schema.String });
const timeout = 30_000;
const hops = 20;
const moved = new Set([301, 302, 303, 307, 308]);

export function executor(tools: ReadonlyMap<string, Tool>, gate: Gatekeeper): Pick<Tool, "id" | "input" | "execute"> {
  return {
    id: "execute",
    input: Input,
    execute: async ({ code }: typeof Input.Type, context: Context): Promise<Result> => {
      const rows: Row[] = [];
      const files: Exclude<Result["content"], string | undefined>[number][] = [];
      const outstanding = new Set<Promise<unknown>>();
      const track = <T>(work: Promise<T>) => {
        outstanding.add(work);
        const drop = () => void outstanding.delete(work);
        work.then(drop, drop);
        return work;
      };
      const call = async (tool: Tool, given: unknown, signal: AbortSignal) => {
        const row: Row = { tool: qualified(tool), input: given, status: "running" };
        rows.push(row);
        const ran = record(given)
          ? await track(gate.call(`${context.id}-${rows.length}`, tool, given, signal))
          : { problem: `\`${row.tool}\` takes one input object` };
        row.status = "problem" in ran ? "error" : "completed";
        if ("problem" in ran) throw new Error(ran.problem);
        files.push(...attachments(ran.result));
        return value(tool, ran.result);
      };
      const runtime = CodeMode.make({
        tools: Object.fromEntries(
          [...tools.values()].map((tool) => [
            qualified(tool),
            Callable.make({
              description: tool.description,
              input: json(tool.input) as Callable.JsonSchema,
              output: (tool.output === undefined
                ? { type: ["string", "null"] }
                : json(tool.output)) as Callable.JsonSchema,
              execute: (given) =>
                Effect.tryPromise({ try: (signal) => call(tool, given, signal), catch: (error) => error }),
            }),
          ]),
        ),
        extensions: [web(gate, context, track)],
      });
      try {
        const result = await Effect.runPromise(runtime.execute(code), { signal: context.signal });
        return {
          content: [{ type: "text", text: format(result, rows) }, ...files],
          ...(result.ok ? {} : { metadata: { error: true } }),
        };
      } finally {
        while (outstanding.size > 0) await Promise.allSettled(outstanding);
      }
    },
  };
}

function qualified(tool: Tool) {
  const name = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return tool.options?.namespace === undefined ? name : `${tool.options.namespace}.${name}`;
}

async function value(tool: Tool, result: Result): Promise<unknown> {
  if (result.output !== undefined)
    return Schema.isSchema(tool.output)
      ? Schema.encodeUnknownPromise(tool.output as Schema.Codec<unknown>)(result.output)
      : result.output;
  const parts = typeof result.content === "string" ? [{ type: "text", text: result.content }] : (result.content ?? []);
  const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  return text === "" ? null : text;
}

function attachments(result: Result) {
  if (typeof result.content === "string") return [];
  return (result.content ?? []).filter(
    (part) => part.type === "file" && part.uri.startsWith(`data:${part.mime};base64,`),
  );
}

function format(result: CodeMode.Result, rows: readonly Row[]) {
  const output = result.ok
    ? typeof result.value === "string"
      ? result.value
      : JSON.stringify(result.value)
    : [
        result.error.message,
        ...(result.error.suggestions ?? []).filter((hint) => !result.error.message.includes(hint)),
        ...(result.error.kind === "ToolFailure" ? failure(rows) : []),
      ]
        .join("\n")
        .trim();
  const warnings =
    result.ok && result.warnings && result.warnings.length > 0
      ? `Warnings:\n${result.warnings.map((item) => `- [${item.kind}] ${item.message}`).join("\n")}`
      : undefined;
  const logs = result.logs && result.logs.length > 0 ? `Logs:\n${result.logs.join("\n")}` : undefined;
  const shown = result.ok && result.value === null && (warnings || logs) ? undefined : output;
  return [shown, warnings, logs].filter((part) => part !== undefined && part !== "").join("\n\n");
}

function failure(rows: readonly Row[]) {
  const failed = rows.filter((row) => row.status === "error");
  if (failed.length !== 1 || rows.length < 2) return [];
  const input = JSON.stringify(failed[0].input ?? {});
  const completed = rows.filter((row) => row.status === "completed").length;
  return [
    "",
    `Failed call: ${failed[0].tool}(${input.length > 300 ? `${input.slice(0, 300)}…` : input})`,
    ...(completed > 0 ? [`Other calls completed: ${completed}. A failed script doesn't undo them.`] : []),
  ];
}

function web(gate: Gatekeeper, context: Context, track: <T>(work: Promise<T>) => Promise<T>) {
  const ask = (url: string, written: string, method: string, signal: AbortSignal) =>
    track(
      gate.assert(
        {
          sessionID: context.sessionID,
          agent: context.agent,
          action: "webfetch",
          resources: [...new Set([written, url])],
          save: site(url),
          metadata: { method, url },
          source: { type: "tool", messageID: context.messageID, id: context.id },
        },
        signal,
      ),
    );
  return Extension.make({
    name: "fetch",
    globals: {
      fetch: Host.fn(
        (args) =>
          Effect.tryPromise({
            try: (signal) =>
              send(String(args[0]), (args[1] ?? {}) as Init, ask, AbortSignal.any([context.signal, signal])),
            catch: (error) => error,
          }),
        { type: "async" },
      ),
    },
  });
}

async function send(
  given: string,
  init: Init,
  ask: (url: string, written: string, method: string, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
) {
  const parsed = URL.parse(given);
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:")
    throw new TypeError(`fetch takes only http and https URLs, not ${given}`);
  if (parsed.username || parsed.password) throw new TypeError("fetch cannot be used with credentials in the URL.");
  parsed.hash = "";
  let target = parsed.href;
  let written = given.split("#")[0];
  let request = outgoing(init);
  let timed: AbortSignal | undefined;
  for (let count = 0; ; count++) {
    signal.throwIfAborted();
    await ask(target, written, request.method?.toUpperCase() ?? "GET", signal);
    signal.throwIfAborted();
    timed ??= AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const response = await globalThis.fetch(target, { ...request, redirect: "manual", signal: timed });
    const location = response.headers.get("location");
    if (!moved.has(response.status) || location === null || init.redirect === "manual")
      return new Extension.StreamingResponse(response, count > 0);
    await response.body?.cancel();
    if (init.redirect === "error") throw new TypeError(`fetch got a redirect from ${target} with redirect: "error".`);
    if (count >= hops) throw new Error(`Too many redirects (more than ${hops})`);
    const next = new URL(location, target);
    if (next.protocol !== "http:" && next.protocol !== "https:")
      throw new Error(`fetch cannot follow a redirect to ${next.protocol} URLs.`);
    if (next.username || next.password) throw new Error("fetch cannot follow a redirect with credentials in the URL.");
    next.hash = "";
    request = redirected(request, response.status, target, next);
    target = next.href;
    written = target;
  }
}

function outgoing({ method, headers, body = null }: Init): Init {
  if (method !== undefined && typeof method !== "string") throw new TypeError("A fetch method must be a string.");
  if (
    body !== null &&
    typeof body !== "string" &&
    !(body instanceof Uint8Array) &&
    !(body instanceof URLSearchParams) &&
    !(body instanceof Blob)
  )
    throw new TypeError("A fetch body must be a string, a Uint8Array, URLSearchParams, or a Blob.");
  return { method, headers: Array.from(new Headers(headers)), body };
}

function redirected(request: Init, status: number, from: string, to: URL): Init {
  const method = request.method?.toUpperCase() ?? "GET";
  const get = status === 303 ? method !== "HEAD" : (status === 301 || status === 302) && method === "POST";
  const headers = new Headers(request.headers);
  if (get)
    for (const name of ["content-type", "content-length", "content-encoding", "content-language", "content-location"])
      headers.delete(name);
  if (new URL(from).origin !== to.origin)
    for (const name of ["authorization", "cookie", "proxy-authorization"]) headers.delete(name);
  return { method: get ? "GET" : request.method, headers: Array.from(headers), body: get ? undefined : request.body };
}

function site(url: string) {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0];
  if (origin) return [origin, `${origin}/*`];
  return /[*?]/.test(url) ? [] : [url];
}

function record(item: unknown): item is Record<string, unknown> {
  return typeof item === "object" && item !== null && !Array.isArray(item);
}
