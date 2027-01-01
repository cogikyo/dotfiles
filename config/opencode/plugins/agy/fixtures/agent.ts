import { appendFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
type Server = { command: string; args: string[]; env: { name: string; value: string }[] };
type Called = { content?: { text?: string }[] };

const mode = process.env.TURN_FAKE_MODE ?? "park";
const log = process.env.TURN_FAKE_LOG ?? "";
const args = { check: [1] };
const profile = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const skip = path.join(profile, "antigravity-cli", "cache", "antigravity-keyring-unavailable");

let server: Server | undefined;
let cancel: (() => void) | undefined;
let prompts = 0;
let next = 1000;
const replies = new Map<number, (result: unknown) => void>();

function note(event: string, detail?: unknown) {
  appendFileSync(log, `${JSON.stringify({ pid: process.pid, event, detail })}\n`);
}

function send(message: object) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function ask(method: string, params: unknown) {
  const id = next++;
  return new Promise<unknown>((resolve) => {
    replies.set(id, resolve);
    send({ id, method, params });
  });
}

function say(sessionId: string, text: string) {
  send({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
}

function opened(sessionId: string) {
  return {
    sessionId,
    configOptions: [{ id: "model", category: "model", currentValue: "fake", options: [{ value: "fake" }] }],
    _meta: { antigravity: { tier: { name: "Google AI Ultra" } } },
  };
}

function connect(spec: Server) {
  const env = { ...process.env, ...Object.fromEntries(spec.env.map((item) => [item.name, item.value])) };
  const child = spawn(spec.command, spec.args, { env, stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map<number, (result: unknown) => void>();
  let buffer = "";
  let id = 0;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (data: string) => {
    buffer += data;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const message: Message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id !== undefined) pending.get(message.id)?.(message.result);
    }
  });
  return (method: string, params: unknown) =>
    new Promise<unknown>((resolve) => {
      id += 1;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
}

async function approve(sessionId: string, toolCallId: string) {
  const name = "mcp_opencode_workflow";
  send({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId, name, status: "pending", rawInput: args } },
  });
  await ask("session/request_permission", {
    sessionId,
    toolCall: { toolCallId, name, rawInput: { ...args, toolSummary: "probe" } },
    options: [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "reject", kind: "reject_once" },
    ],
  });
}

function read(result: unknown) {
  return ((result as Called | undefined)?.content ?? []).map((item) => item.text ?? "").join("\n");
}

async function probe(sessionId: string) {
  if (!server) throw new Error("no MCP server");
  const call = connect(server);
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake" } });
  await call("tools/list", {});
  const workflow = () => call("tools/call", { name: "workflow", arguments: args });
  if (mode === "double") {
    await approve(sessionId, "call_a");
    await approve(sessionId, "call_b");
    const answers = await Promise.all([workflow(), workflow()]);
    note("concurrent", answers.map(read));
    note("repeat", read(await workflow()));
    say(sessionId, "double done");
    return { stopReason: "end_turn" };
  }
  await approve(sessionId, "call_a");
  const answer = workflow();
  const stopped = new Promise<"cancelled">((resolve) => (cancel = () => resolve("cancelled")));
  if (mode === "settle") {
    await new Promise((resolve) => process.once("SIGUSR1", resolve));
    note("settled");
    say(sessionId, "MCP tool call timed out");
    return { stopReason: "end_turn" };
  }
  const settled = await Promise.race([answer, stopped]);
  if (settled === "cancelled") {
    note("cancelled");
    return { stopReason: "cancelled" };
  }
  note("answer", read(settled));
  say(sessionId, `got ${read(settled)}`);
  return { stopReason: "end_turn" };
}

async function prompt(params: Record<string, unknown>) {
  const sessionId = String(params.sessionId);
  const blocks = (params.prompt ?? []) as { text?: string }[];
  const body = blocks.map((block) => block.text ?? "").join("\n");
  note("prompt", body);
  prompts += 1;
  if (prompts === 1 && body.includes("PROBE")) return probe(sessionId);
  say(sessionId, `echo: ${body}`);
  return { stopReason: "end_turn" };
}

async function handle(message: Message) {
  const { id, method, params = {} } = message;
  if (method === undefined) {
    if (id !== undefined) replies.get(id)?.(message.result);
    return;
  }
  if (method === "session/cancel") {
    note("cancel");
    cancel?.();
    return;
  }
  if (method === "initialize")
    return send({ id, result: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  if (method === "session/new" || method === "session/resume") {
    if (existsSync(skip)) return send({ id, error: { code: -32000, message: "Authentication required" } });
    server = (params.mcpServers as Server[] | undefined)?.[0];
    const sessionId = method === "session/new" ? `fake-${process.pid}` : String(params.sessionId);
    if (method === "session/resume") note("resume", sessionId);
    return send({ id, result: opened(sessionId) });
  }
  if (method === "session/prompt") return send({ id, result: await prompt(params) });
  send({ id, error: { code: -32601, message: `${method} is not supported` } });
}

note("start");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data: string) => {
  input += data;
  for (let end = input.indexOf("\n"); end !== -1; end = input.indexOf("\n")) {
    const message: Message = JSON.parse(input.slice(0, end));
    input = input.slice(end + 1);
    void handle(message);
  }
});
process.stdin.on("end", () => process.exit(0));
