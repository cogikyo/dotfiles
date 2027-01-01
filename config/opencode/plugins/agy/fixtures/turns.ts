import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { profile } from "../cli.ts";
import { Agy, type Setup } from "../model.ts";
import { Session, type Usage } from "../session.ts";
import { turns, type Turn } from "../turn.ts";

type Entry = { pid: number; event: string; detail?: unknown };
type Step = { text: string; calls: string[]; finish: string | undefined };

const root = process.env.TURN_TEST_ROOT ?? "";
const log = path.join(root, "agent.log");
const command = path.join(root, "agent");
const bun = Bun.which("bun") ?? "bun";
writeFileSync(
  command,
  `#!/bin/sh\nexec '${bun}' --config=/dev/null --no-env-file '${path.join(import.meta.dir, "agent.ts")}' "$@"\n`,
);
chmodSync(command, 0o755);
process.env.TURN_FAKE_LOG = log;

const schema = {
  type: "object" as const,
  properties: { check: { type: "array" as const, items: { type: "integer" as const } } },
  required: ["check"],
};
const tools = [{ type: "function" as const, name: "workflow", description: "Ticks items.", inputSchema: schema }];
const system = { role: "system" as const, content: "test" };
const ask = { role: "user" as const, content: [{ type: "text" as const, text: "PROBE" }] };

const cleared = new Set<unknown>();
const clear = globalThis.clearTimeout;
globalThis.clearTimeout = ((id?: Timer) => {
  cleared.add(id);
  clear(id);
}) as typeof clearTimeout;

let opening: (() => void) | undefined;
const open = Session.open.bind(Session);
Session.open = (start, sink) => {
  opening?.();
  return open(start, sink);
};

function entries(): Entry[] {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Entry);
}

function pids() {
  return [...new Set(entries().map((entry) => entry.pid))];
}

function details(event: string) {
  return entries().flatMap((entry) => (entry.event === event ? [entry.detail] : []));
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lane(name: string) {
  writeFileSync(log, "");
  return `ses_turn_${name}`;
}

function agent(id: string, mode: string) {
  process.env.TURN_FAKE_MODE = mode;
  let steps = 0;
  return new Agy("fake", {
    command,
    permission: {
      assert: async () => {},
      list: async () => [],
      reply: async () => {},
    } as unknown as Setup["permission"],
    locate: async () => ({ session: id, agent: "collab", directory: root }),
    catalog: async () => [{ name: "workflow", description: "Ticks items.", inputSchema: schema }],
    step: async () => `msg_${(steps += 1)}`,
    seen: new Map(),
    finish: async () => "",
    interrupt: async () => {},
  });
}

async function step(
  model: Agy,
  id: string,
  prompt: LanguageModelV3Prompt,
): Promise<Step & { parts: LanguageModelV3StreamPart[] }> {
  const { stream } = await model.doStream({
    prompt,
    tools,
    headers: { "x-opencode-session-id": id, "x-opencode-kind": "primary", "x-opencode-agent": "collab" },
  });
  const parts: LanguageModelV3StreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return {
    parts,
    text: parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join(""),
    calls: parts.flatMap((part) =>
      part.type === "tool-call" ? [`${part.toolName}${part.providerExecuted ? " hosted" : ""}`] : [],
    ),
    finish: parts.flatMap((part) => (part.type === "finish" ? [part.finishReason.unified] : []))[0],
  };
}

function shown({ text, calls, finish }: Step): Step {
  return { text, calls, finish };
}

function called(parts: LanguageModelV3StreamPart[]) {
  const call = parts.find((part) => part.type === "tool-call");
  if (call?.type !== "tool-call") throw new Error("the step made no tool call");
  return {
    role: "assistant" as const,
    content: [
      {
        type: "tool-call" as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: JSON.parse(call.input),
        providerOptions: call.providerMetadata,
      },
    ],
  };
}

function answered(parts: LanguageModelV3StreamPart[], value: string): LanguageModelV3Prompt {
  const call = called(parts);
  const { toolCallId, toolName } = call.content[0];
  return [
    system,
    ask,
    call,
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output: { type: "text", value } }] },
  ];
}

function parked(id: string): Turn {
  const turn = turns().get(id);
  if (!turn) throw new Error(`no waiting turn for ${id}`);
  return turn;
}

async function gone(id: string) {
  for (let left = 400; left > 0 && turns().has(id); left -= 1) await Bun.sleep(5);
  return !turns().has(id);
}

async function live() {
  const id = lane("live");
  const model = agent(id, "park");
  const first = await step(model, id, [system, ask]);
  const second = await step(model, id, answered(first.parts, "workflow ok"));
  return { first: shown(first), second: shown(second), processes: pids().length, registry: [...turns().keys()] };
}

async function accounting() {
  const id = lane("accounting");
  const model = agent(id, "park");
  const reports: (Usage | undefined)[] = [
    { inputTokens: 30, outputTokens: 12, thoughtTokens: 4, cachedReadTokens: 80, cachedWriteTokens: 3 },
    undefined,
    { inputTokens: 20, outputTokens: 18, thoughtTokens: 6, cachedReadTokens: 100, cachedWriteTokens: 4 },
  ];
  const original = Session.open.bind(Session);
  Session.open = async (start, sink) => {
    const session = await original(start, sink);
    const prompt = session.prompt.bind(session);
    session.prompt = async (blocks) => {
      sink.update({ sessionUpdate: "usage_update", used: 90 });
      const result = await prompt(blocks);
      sink.update({ sessionUpdate: "usage_update", used: 150 });
      return { ...result, usage: reports.shift() };
    };
    return session;
  };
  try {
    const first = await step(model, id, [system, ask]);
    parked(id).gate.take = () => (reports.length ? ["refused"] : []);
    const second = await step(model, id, answered(first.parts, "workflow ok"));
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "echo" }] }];
    reports.push({ inputTokens: 10, outputTokens: 200, thoughtTokens: 25 });
    const generated = await model.doGenerate({ prompt });
    const missing = await model.doGenerate({ prompt });
    return {
      pause: first.parts.find((part) => part.type === "finish"),
      final: second.parts.find((part) => part.type === "finish"),
      generated: { usage: generated.usage, providerMetadata: generated.providerMetadata },
      missing: { usage: missing.usage, providerMetadata: missing.providerMetadata },
    };
  } finally {
    Session.open = original;
  }
}

async function forward() {
  const id = lane("forward");
  const model = agent(id, "park");
  const first = await step(model, id, [system, ask]);
  const turn = parked(id);
  const timer = Reflect.get(turn, "timer");
  const resume = turn.resume.bind(turn);
  let disarmed = false;
  turn.resume = (reply) => {
    disarmed = cleared.has(timer);
    void turn.cancel();
    return resume(reply);
  };
  const second = await step(model, id, answered(first.parts, "workflow ok"));
  return {
    first: shown(first),
    disarmed,
    second: shown(second),
    sessions: new Set(details("resume")).size,
    processes: pids().length,
    registry: [...turns().keys()],
  };
}

async function reverse() {
  const id = lane("reverse");
  const model = agent(id, "park");
  const first = await step(model, id, [system, ask]);
  const turn = parked(id);
  const [old] = pids();
  const cancelling = turn.cancel();
  const held = turns().get(id) === turn;
  let racing: boolean | undefined;
  opening = () => (racing = alive(old));
  const message = { role: "user" as const, content: [{ type: "text" as const, text: "new message" }] };
  const second = await step(model, id, [system, ask, called(first.parts), message]);
  opening = undefined;
  const shared = turn.cancel() === cancelling;
  return {
    held,
    oldAliveAtOpen: racing,
    shared,
    second: shown(second),
    registry: [...turns().keys()],
  };
}

async function settle() {
  const id = lane("settle");
  const model = agent(id, "settle");
  const first = await step(model, id, [system, ask]);
  const [old] = pids();
  process.kill(old, "SIGUSR1");
  const released = await gone(id);
  const second = await step(model, id, answered(first.parts, "workflow ok (token 9182)"));
  return {
    first: shown(first),
    released,
    second: shown(second),
    sessions: new Set(details("resume")).size,
    processes: pids().length,
    registry: [...turns().keys()],
  };
}

async function double() {
  const id = lane("double");
  const model = agent(id, "double");
  const first = await step(model, id, [system, ask]);
  const second = await step(model, id, answered(first.parts, "workflow ok"));
  return {
    first: shown(first),
    second: shown(second),
    concurrent: details("concurrent")[0],
    repeat: details("repeat")[0],
  };
}

async function keyring() {
  const id = lane("keyring");
  const cache = path.join(profile, "antigravity-cli", "cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(path.join(cache, "antigravity-keyring-unavailable"), new Date().toISOString());
  const message = { role: "user" as const, content: [{ type: "text" as const, text: "hello" }] };
  return shown(await step(agent(id, "park"), id, [system, message]));
}

const results = {
  live: await live(),
  accounting: await accounting(),
  forward: await forward(),
  reverse: await reverse(),
  settle: await settle(),
  double: await double(),
  keyring: await keyring(),
};
console.log(JSON.stringify(results));
process.exit(0);
