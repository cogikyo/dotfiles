import { describe, expect, test } from "bun:test";
import type { Message } from "@opencode/ai/effect";
import { Effect } from "effect";
import { flatten, hosted } from "./legacy-gemini.ts";
import plugin from "./server.ts";

type HookEvent = { sessionID: string; messages: Message[]; system: unknown[] };
type Hook = (event: HookEvent) => Promise<void>;

const userMessage: Message = { id: "m_user", role: "user", content: [{ type: "text", text: "check status" }] };

const legacyAssistant: Message = {
  id: "m_gem",
  role: "assistant",
  content: [
    { type: "text", text: "Running command." },
    { type: "tool-call", id: "c1", name: "run_command", input: { cmd: "git status" }, providerExecuted: true },
    {
      type: "tool-result",
      id: "c1",
      name: "run_command",
      result: { type: "text", value: "clean" },
      providerExecuted: true,
    },
    { type: "tool-call", id: "c2", name: "read", input: { path: "README.md" } },
  ],
};

const anthropicSearch: Message = {
  id: "m_anth",
  role: "assistant",
  content: [
    { type: "tool-call", id: "s1", name: "web_search", input: { query: "opencode" }, providerExecuted: true },
    {
      type: "tool-result",
      id: "s1",
      name: "web_search",
      result: { type: "json", value: { hits: 3 } },
      providerExecuted: true,
    },
  ],
};

async function setupHooks() {
  const hooks = new Map<string, Hook[]>();
  let contextCalls = 0;

  const ctx = {
    app: { channel: "local" },
    rpc: { register: async () => undefined },
    tool: { transform: async () => undefined },
    event: { subscribe: async function* () {} },
    session: {
      get: async () => ({ id: "ses_1", metadata: {} }),
      update: async () => undefined,
      context: async () => {
        contextCalls += 1;
        return [
          { id: "m_gem", type: "assistant", model: { providerID: "gemini" } },
          { id: "m_anth", type: "assistant", model: { providerID: "anthropic" } },
        ];
      },
      hook: async (kind: string, fn: Hook) => {
        hooks.set(kind, [...(hooks.get(kind) ?? []), fn]);
      },
    },
  };

  const setup = Reflect.get(plugin, "setup");
  if (typeof setup !== "function") throw new Error("sessions plugin has no setup function");
  await Effect.runPromise(Effect.promise(() => Promise.resolve(Reflect.apply(setup, plugin, [ctx]))));
  return { hooks, calls: () => contextCalls };
}

describe("sessions/legacy-gemini", () => {
  test("hosted matches only assistant messages with providerExecuted tool parts", () => {
    expect(hosted(legacyAssistant)).toBe(true);
    expect(hosted(anthropicSearch)).toBe(true);
    expect(hosted(userMessage)).toBe(false);
    expect(
      hosted({
        id: "m_plain",
        role: "assistant",
        content: [{ type: "tool-call", id: "c1", name: "read", input: {} }],
      }),
    ).toBe(false);
  });

  test("flatten rewrites only matching legacy gemini providerExecuted parts and clips long payloads", () => {
    const huge = "x".repeat(2100);
    const longMessage: Message = {
      id: "m_long",
      role: "assistant",
      content: [
        { type: "tool-call", id: "c3", name: "search", input: { q: huge }, providerExecuted: true },
        {
          type: "tool-result",
          id: "c3",
          name: "search",
          result: { type: "text", value: huge },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          id: "c4",
          name: "check",
          result: { type: "error", value: { code: "denied" } },
          providerExecuted: true,
        },
      ],
    };

    const result = flatten([userMessage, legacyAssistant, anthropicSearch, longMessage], new Set(["m_gem", "m_long"]));
    expect(result[0]).toBe(userMessage);
    expect(result[2]).toBe(anthropicSearch);
    expect(result[1]).toEqual({
      id: "m_gem",
      role: "assistant",
      providerMetadata: undefined,
      content: [
        { type: "text", text: "Running command." },
        { type: "text", text: '[tool call run_command]\n{"cmd":"git status"}' },
        { type: "text", text: "[tool result run_command]\nclean" },
        { type: "tool-call", id: "c2", name: "read", input: { path: "README.md" } },
      ],
    });

    const clipped = result[3];
    expect(clipped.role).toBe("assistant");
    if (clipped.role !== "assistant") throw new Error("expected assistant");
    expect(clipped.content).toEqual([
      { type: "text", text: `[tool call search]\n${JSON.stringify({ q: huge }).slice(0, 2000)}…` },
      { type: "text", text: `[tool result search]\n${"x".repeat(2000)}…` },
      { type: "text", text: '[tool result check]\n{"code":"denied"}' },
    ]);
  });

  test("sessions plugin hooks context, compaction, and generate to flatten legacy gemini turns", async () => {
    const { hooks, calls } = await setupHooks();
    const kinds = ["context", "compaction", "generate"] as const;

    await Promise.all(
      kinds.map(async (kind) => {
        const list = hooks.get(kind) ?? [];
        expect(list.length).toBeGreaterThan(0);
        const plain: HookEvent = { sessionID: "ses_1", messages: [userMessage], system: [] };
        await Promise.all(list.map((hook) => hook(plain)));
      }),
    );
    expect(calls()).toBe(0);

    await Promise.all(
      kinds.map(async (kind) => {
        const list = hooks.get(kind) ?? [];
        const event: HookEvent = {
          sessionID: "ses_1",
          messages: [userMessage, legacyAssistant, anthropicSearch],
          system: [],
        };
        await Promise.all(list.map((hook) => hook(event)));
        expect(event.messages[1].role === "assistant" && event.messages[1].content[1]).toEqual({
          type: "text",
          text: '[tool call run_command]\n{"cmd":"git status"}',
        });
        expect(event.messages[2]).toBe(anthropicSearch);
      }),
    );
    expect(calls()).toBe(3);
  });
});
