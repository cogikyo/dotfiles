import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { describe, expect, test } from "bun:test";
import type { Message } from "@opencode/ai/effect";
import { Effect } from "effect";
import { budget, flatten, hosted, plan, type Meta } from "./history.ts";
import plugin from "./server.ts";
import { spill } from "./tools.ts";

type HookEvent = { sessionID: string; model: { providerID: string }; messages: Message[]; system: unknown[] };
type Hook = (event: HookEvent) => Promise<void>;

const other = { providerID: "anthropic" };

const userMessage: Message = { id: "m_user", role: "user", content: [{ type: "text", text: "check status" }] };

const agyAssistant: Message = {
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
    session: {
      get: async () => ({ id: "ses_1", metadata: {} }),
      update: async () => undefined,
      context: async () => {
        contextCalls += 1;
        return [
          { id: "m_gem", type: "assistant", model: { providerID: "agy" } },
          { id: "m_old", type: "assistant", model: { providerID: "gemini" } },
          { id: "m_anth", type: "assistant", model: { providerID: "anthropic" } },
        ];
      },
      hook: async (kind: string, fn: Hook) => {
        hooks.set(kind, [...(hooks.get(kind) ?? []), fn]);
      },
    },
    permission: { hook: async () => undefined },
    provider: { transform: async () => undefined },
    aisdk: { hook: async () => undefined },
    event: { subscribe: async function* () {} },
  };

  const setup = Reflect.get(plugin, "setup");
  if (typeof setup !== "function") throw new Error("agy plugin has no setup function");
  await Effect.runPromise(Effect.promise(() => Promise.resolve(Reflect.apply(setup, plugin, [ctx]))));
  return { hooks, calls: () => contextCalls };
}

describe("agy/history", () => {
  test("hosted matches only assistant messages with providerExecuted tool parts", () => {
    expect(hosted(agyAssistant)).toBe(true);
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

  test("flatten rewrites only matching agy providerExecuted parts and clips long payloads", () => {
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

    const result = flatten([userMessage, agyAssistant, anthropicSearch, longMessage], new Set(["m_gem", "m_long"]));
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

  test("agy plugin hooks context, compaction, and generate to flatten agy turns on other providers", async () => {
    const { hooks, calls } = await setupHooks();
    const kinds = ["context", "compaction", "generate"] as const;

    await Promise.all(
      kinds.map(async (kind) => {
        const list = hooks.get(kind) ?? [];
        expect(list.length).toBeGreaterThan(0);
        const plain: HookEvent = { sessionID: "ses_1", model: other, messages: [userMessage], system: [] };
        await Promise.all(list.map((hook) => hook(plain)));
      }),
    );
    expect(calls()).toBe(0);

    await Promise.all(
      kinds.map(async (kind) => {
        const list = hooks.get(kind) ?? [];
        const event: HookEvent = {
          sessionID: "ses_1",
          model: other,
          messages: [
            userMessage,
            agyAssistant,
            anthropicSearch,
            { id: "m_old", role: "assistant", content: agyAssistant.content },
          ],
          system: [],
        };
        await Promise.all(list.map((hook) => hook(event)));
        expect(event.messages[1].role === "assistant" && event.messages[1].content[1]).toEqual({
          type: "text",
          text: '[tool call run_command]\n{"cmd":"git status"}',
        });
        expect(event.messages[2]).toBe(anthropicSearch);
        expect(event.messages[3].content).toEqual(event.messages[1].content);
      }),
    );
    expect(calls()).toBe(3);
  });
});

function userTurn(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistantTurn(text: string, meta?: Meta): LanguageModelV3Prompt[number] {
  return {
    role: "assistant",
    content: [{ type: "text", text, ...(meta && { providerOptions: { agy: meta } }) }],
  };
}

function blockText(blocks: { type: string; text?: string }[]) {
  const first = blocks[0];
  if (first?.type !== "text" || typeof first.text !== "string") throw new Error("expected text block");
  return first.text;
}

describe("agy/replay budget", () => {
  test("under-budget replay matches the exact unbudgeted format", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "forwarded system prompt" },
      userTurn("first question"),
      assistantTurn("first answer"),
      userTurn("latest question"),
    ];
    const planned = plan(prompt, "ses_1");
    expect(planned.system).toBe("forwarded system prompt");
    expect(blockText(planned.full)).toBe(
      [
        "The earlier part of this conversation is replayed below because its agent session could not be resumed; its images are attached in order after this text.",
        "[user]\nfirst question",
        "[assistant]\nfirst answer",
        "[latest message]",
        "latest question",
      ].join("\n\n"),
    );
  });

  test("oversized history keeps compaction head, newest turns, omitted marker, and intact latest message within budget", () => {
    const summary = "<conversation-checkpoint>\n<summary>\nHEAD-SUMMARY-TOKEN\n</summary>\n</conversation-checkpoint>";
    const pad = "history line ".repeat(600);
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "sys" },
      userTurn(summary),
      ...Array.from({ length: 44 }, (_, i) =>
        i % 2 === 0 ? assistantTurn(`TURN-${i} ${pad}`) : userTurn(`TURN-${i} ${pad}`),
      ),
      assistantTurn("NEWEST-HISTORY-TOKEN final earlier reply"),
      userTurn("LATEST-MESSAGE-TOKEN answer this"),
    ];
    const text = blockText(plan(prompt, "ses_1").full);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
    expect(text).toContain("HEAD-SUMMARY-TOKEN");
    expect(text).toContain("NEWEST-HISTORY-TOKEN");
    expect(text).toMatch(/\[\d+ earlier entries omitted to fit agy's prompt limit\]/);
    expect(text.endsWith("[latest message]\n\nLATEST-MESSAGE-TOKEN answer this")).toBe(true);
    expect(text).not.toContain("TURN-2 ");
  });

  test("multi-byte head and newest entry clip on valid UTF-8 rune boundaries", () => {
    const head = `HEAD-${"😀".repeat(20_000)}`;
    const newest = `NEWEST-${"あ".repeat(90_000)}`;
    const prompt: LanguageModelV3Prompt = [
      userTurn(head),
      assistantTurn("dropped middle"),
      assistantTurn(newest),
      userTurn("LATEST-UTF8"),
    ];
    const text = blockText(plan(prompt, "ses_1").full);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
    expect(text).not.toContain("\uFFFD");
    expect(Buffer.from(text).toString("utf8")).toBe(text);
    expect(text).toContain("HEAD-");
    expect(text).toContain("NEWEST-");
    expect(text).toContain("[1 earlier entry omitted to fit agy's prompt limit]");
    expect(text.endsWith("[latest message]\n\nLATEST-UTF8")).toBe(true);
  });
});

describe("agy/prompt spill", () => {
  test("oversized latest message on full and next spills full text to disk and stays under budget", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "agy-spill-"));
    try {
      const huge = `${Array.from({ length: 5000 }, (_, i) => `line-${i} ${"x".repeat(45)}`).join("\n")}\nTAIL-SENTINEL`;
      const firstFile = path.join(dir, "first.txt");
      const spilledFirst = await spill(plan([userTurn(huge)], "ses_1").full, firstFile, budget, "prompt");
      expect(Buffer.byteLength(blockText(spilledFirst))).toBeLessThanOrEqual(budget);
      expect(blockText(spilledFirst)).toContain(firstFile);
      expect(await readFile(firstFile, "utf8")).toBe(huge);

      const meta = plan([userTurn("earlier")], "ses_1").meta("agy_1");
      const resumed = plan([userTurn("earlier"), assistantTurn("ok", meta), userTurn(huge)], "ses_1");
      expect(resumed.known?.session).toBe("agy_1");

      const replayFile = path.join(dir, "replay.txt");
      const spilledReplay = await spill(resumed.full, replayFile, budget, "prompt");
      expect(Buffer.byteLength(blockText(spilledReplay))).toBeLessThanOrEqual(budget);
      expect(blockText(spilledReplay)).toContain(replayFile);
      expect(await readFile(replayFile, "utf8")).toContain("TAIL-SENTINEL");

      const nextFile = path.join(dir, "next.txt");
      const spilledNext = await spill(resumed.next, nextFile, budget, "prompt");
      expect(Buffer.byteLength(blockText(spilledNext))).toBeLessThanOrEqual(budget);
      expect(blockText(spilledNext)).toContain(nextFile);
      expect(await readFile(nextFile, "utf8")).toBe(huge);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("replay with room between -2 and 52 omits the marker so latest stays inline and within budget", () => {
    const intro =
      "The earlier part of this conversation is replayed below because its agent session could not be resumed; its images are attached in order after this text.";
    const base = Buffer.byteLength([intro, "[latest message]", ""].join("\n\n"));
    for (const room of [-2, 0, 1, 30, 52]) {
      const latestLen = budget - base - 2 - room;
      const latest = `${"L".repeat(latestLen - 6)}LATEST`;
      const prompt: LanguageModelV3Prompt = [
        userTurn("HEAD".repeat(100)),
        assistantTurn("x".repeat(5000)),
        userTurn("y".repeat(5000)),
        assistantTurn("NEWEST".repeat(100)),
        userTurn(latest),
      ];
      const text = blockText(plan(prompt, "ses_1").full);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
      expect(text.endsWith(`[latest message]\n\n${latest}`)).toBe(true);
    }
  });

  test("multi-user full and next budget earlier user messages so the latest question stays inline and last", () => {
    const checkpoint = `<conversation-checkpoint>\n${"s".repeat(200_000)}`;
    const question = "LATEST-POST-COMPACT-QUESTION";

    const first = blockText(plan([userTurn(checkpoint), userTurn(question)], "ses_1").full);
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(budget);
    expect(first.startsWith("<conversation-checkpoint>\n")).toBe(true);
    expect(first.endsWith(`\n\n${question}`)).toBe(true);

    const meta = plan([userTurn("earlier")], "ses_1").meta("agy_1");
    const resumed = plan(
      [userTurn("earlier"), assistantTurn("ok", meta), userTurn(checkpoint), userTurn(question)],
      "ses_1",
    );
    expect(resumed.known?.session).toBe("agy_1");
    const next = blockText(resumed.next);
    expect(Buffer.byteLength(next)).toBeLessThanOrEqual(budget);
    expect(next.startsWith("<conversation-checkpoint>\n")).toBe(true);
    expect(next.endsWith(`\n\n${question}`)).toBe(true);
  });
});
