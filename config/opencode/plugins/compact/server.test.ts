import { expect, test } from "bun:test";
import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { Effect } from "effect";
import type { HookMessage } from "./nudge.ts";
import compactPlugin, { hasImages } from "./server.ts";

type ContextEvent = {
  readonly sessionID: string;
  readonly model: { readonly providerID: string; readonly id: string };
  messages: HookMessage[];
};

type CompactionEvent = {
  readonly sessionID: string;
  readonly model: { readonly providerID: string; readonly id: string };
  system: Array<{ type: string; text: string }>;
  messages: HookMessage[];
  result?: { summary: string; metadata?: Record<string, unknown> };
};

type ToolDef = {
  name: string;
  execute: (input: Record<string, unknown>, context: { sessionID: string }) => Promise<{ content: string }>;
};

type AfterEvent = {
  tool: string;
  status: string;
  sessionID: string;
  input: unknown;
  result: { content: unknown };
};

type SessionStub = {
  id: string;
  parentID?: string;
  title?: string;
  location: { directory: string; workspaceID?: string };
  model?: { providerID: string; id: string };
  agent?: string;
  metadata?: Record<string, unknown>;
  time: { created: number; updated: number; busy?: number; idle?: number };
};

function createStream() {
  const queue: OpenCodeEvent[] = [];
  let wait: ((result: IteratorResult<OpenCodeEvent>) => void) | undefined;
  let closed = false;
  const iterable: AsyncIterable<OpenCodeEvent> = {
    [Symbol.asyncIterator]: () => ({
      next() {
        if (queue.length) return Promise.resolve({ value: queue.shift()!, done: false });
        if (closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          wait = resolve;
        });
      },
    }),
  };
  return {
    iterable,
    push: async (event: OpenCodeEvent) => {
      if (wait) {
        const resolve = wait;
        wait = undefined;
        resolve({ value: event, done: false });
      } else {
        queue.push(event);
      }
      await Bun.sleep(10);
    },
    close: () => {
      closed = true;
      wait?.({ value: undefined, done: true });
      wait = undefined;
    },
  };
}

function createHarness() {
  const storage = new Map<string, unknown>();
  const sessions = new Map<string, SessionStub>();
  const childrenByParent = new Map<string, SessionStub[]>();
  const contexts = new Map<string, unknown[]>();
  const synthetics: Record<string, unknown>[] = [];
  const compacts: Record<string, unknown>[] = [];
  const stream = createStream();
  let tool: ToolDef | undefined;
  let afterHook: ((event: AfterEvent) => Promise<void>) | undefined;
  let contextHook: ((event: ContextEvent) => Promise<void>) | undefined;
  let compactionHook: ((event: CompactionEvent) => Promise<void>) | undefined;

  const ctx = {
    app: { channel: "test" },
    location: { directory: "/repo" },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
      remove: async (key: string) => void storage.delete(key),
      scan: async () => ({ entries: [], next: undefined }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const found = sessions.get(sessionID);
        if (!found) throw new Error(`missing ${sessionID}`);
        return found;
      },
      list: async ({ parentID }: { parentID: string }) => ({
        data: childrenByParent.get(parentID) ?? [],
        cursor: { next: undefined },
      }),
      context: async ({ sessionID }: { sessionID: string }) => contexts.get(sessionID) ?? [],
      synthetic: async (payload: Record<string, unknown>) => void synthetics.push(payload),
      compact: async (payload: Record<string, unknown>) => void compacts.push(payload),
      hook: async (name: string, fn: (event: never) => Promise<void>) => {
        if (name === "context") contextHook = fn as (event: ContextEvent) => Promise<void>;
        if (name === "compaction") compactionHook = fn as (event: CompactionEvent) => Promise<void>;
      },
    },
    tool: {
      transform: async (fn: (editor: { add: (def: ToolDef) => void }) => void) =>
        fn({ add: (def) => void (tool = def) }),
      hook: async (name: string, fn: (event: AfterEvent) => Promise<void>) => {
        if (name === "execute.after") afterHook = fn;
      },
    },
    rpc: () => ({ state: async () => ({}), list: async () => ({ questions: [], omitted: 0 }) }),
    event: { subscribe: () => stream.iterable },
  } as unknown as Plugin.Context;

  return {
    storage,
    sessions,
    childrenByParent,
    contexts,
    synthetics,
    compacts,
    push: (event: Record<string, unknown>) => stream.push(event as unknown as OpenCodeEvent),
    start: async () => {
      const dispose = await Effect.runPromise(Effect.promise(async () => compactPlugin.setup(ctx)));
      return () => {
        stream.close();
        void dispose?.();
      };
    },
    tool: () => tool!,
    afterHook: () => afterHook!,
    contextHook: () => contextHook!,
    compactionHook: () => compactionHook!,
  };
}

function userMsg(id: string, text: string): HookMessage {
  return { id, role: "user", content: [{ type: "text", text }] };
}

function toolMsg(id: string): HookMessage {
  return { id, role: "tool", content: [{ type: "text", text: "ok" }] };
}

function partText(message: HookMessage | undefined, index: number) {
  const part = message?.content[index];
  if (typeof part !== "object" || part === null) return "";
  return "type" in part && part.type === "text" && "text" in part && typeof part.text === "string" ? part.text : "";
}

function stepEnded(sessionID: string, input: number, finish: "stop" | "tool-calls" | "length" = "stop", dir = "/repo") {
  return {
    type: "session.step.ended",
    location: { directory: dir },
    data: { sessionID, finish, tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
  };
}

async function rejected(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected rejection");
}

test("arms context notes only after session.execution.succeeded and replays cache-safely", async () => {
  const h = createHarness();
  const now = Date.now();
  h.sessions.set("ses_root", {
    id: "ses_root",
    location: { directory: "/repo" },
    time: { created: now, updated: now },
  });
  const stop = await h.start();
  try {
    const claude = { providerID: "anthropic", id: "claude-opus-5-5" };
    const openai = { providerID: "openai", id: "gpt-5.4" };
    await h.push(stepEnded("ses_root", 360_000, "tool-calls"));

    const midTurnSteer: ContextEvent = {
      sessionID: "ses_root",
      model: claude,
      messages: [userMsg("m0", "hi"), userMsg("m_steer", "bg subagent done")],
    };
    await h.contextHook()(midTurnSteer);
    expect(midTurnSteer.messages[1]?.content).toHaveLength(1);
    expect(h.storage.size).toBe(0);

    await h.push({ type: "session.execution.succeeded", data: { sessionID: "ses_root" } });
    const headOnly: ContextEvent = { sessionID: "ses_root", model: claude, messages: [userMsg("m0", "<checkpoint>")] };
    await h.contextHook()(headOnly);
    expect(headOnly.messages[0]?.content).toHaveLength(1);

    const turn1: ContextEvent = {
      sessionID: "ses_root",
      model: claude,
      messages: [userMsg("m0", "hi"), userMsg("m1", "next")],
    };
    await h.contextHook()(turn1);
    const anchored = partText(turn1.messages[1], 1);
    expect(anchored).toContain("Context note: 350K tokens.");

    const midTurn: ContextEvent = {
      sessionID: "ses_root",
      model: claude,
      messages: [userMsg("m0", "hi"), userMsg("m1", "next"), toolMsg("t2")],
    };
    await h.contextHook()(midTurn);
    expect(partText(midTurn.messages[1], 1)).toBe(anchored);

    await h.push(stepEnded("ses_root", 360_000, "stop"));
    await h.push({ type: "session.execution.succeeded", data: { sessionID: "ses_root" } });
    const switched: ContextEvent = {
      sessionID: "ses_root",
      model: openai,
      messages: [userMsg("m0", "hi"), userMsg("m1", "next"), userMsg("m2", "go")],
    };
    await h.contextHook()(switched);
    expect(partText(switched.messages[1], 1)).toBe(anchored);
    expect(partText(switched.messages[2], 1)).toContain("Model target reached (350K)");
  } finally {
    stop();
  }
});

test("clears stale cross-location requests on session.moved and foreign compaction end", async () => {
  const h = createHarness();
  const now = Date.now();
  h.sessions.set("ses_root", {
    id: "ses_root",
    location: { directory: "/repo" },
    time: { created: now, updated: now },
  });
  const stop = await h.start();
  try {
    const claude = { providerID: "anthropic", id: "claude-opus-5-5" };
    await h.push({
      type: "session.inbox.enqueued",
      data: { sessionID: "ses_root", inboxID: "inb_1", item: { type: "compaction" } },
    });
    await h.push({ type: "session.moved", data: { sessionID: "ses_root" } });
    await h.push(stepEnded("ses_root", 360_000, "stop"));
    await h.push({ type: "session.execution.succeeded", data: { sessionID: "ses_root" } });

    const evt: ContextEvent = {
      sessionID: "ses_root",
      model: claude,
      messages: [userMsg("m0", "hi"), userMsg("m1", "after move")],
    };
    await h.contextHook()(evt);
    expect(partText(evt.messages[1], 1)).toContain("Context note: 350K tokens.");

    await h.push({
      type: "session.inbox.enqueued",
      data: { sessionID: "ses_root", inboxID: "inb_2", item: { type: "compaction" } },
    });
    await h.push({
      type: "session.compaction.ended",
      location: { directory: "/other" },
      created: now,
      data: { sessionID: "ses_root" },
    });
    await h.push(stepEnded("ses_root", 410_000, "stop"));
    await h.push({ type: "session.execution.succeeded", data: { sessionID: "ses_root" } });

    const evt2: ContextEvent = {
      sessionID: "ses_root",
      model: claude,
      messages: [userMsg("m0", "hi"), userMsg("m1", "after move"), userMsg("m2", "target")],
    };
    await h.contextHook()(evt2);
    expect(partText(evt2.messages[2], 1)).toContain("Model target reached (400K)");
  } finally {
    stop();
  }
});

test("defers unrequested compact and workflow end to turn end and clears pendingCompact on idle", async () => {
  const h = createHarness();
  const now = Date.now();
  h.sessions.set("ses_root", {
    id: "ses_root",
    location: { directory: "/repo" },
    model: { providerID: "anthropic", id: "claude-opus-5-5" },
    time: { created: now, updated: now },
  });
  h.contexts.set("ses_root", [
    {
      type: "assistant",
      model: { providerID: "anthropic", id: "claude-opus-5-5" },
      tokens: { input: 300_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [],
    },
  ]);
  const stop = await h.start();
  try {
    expect(await rejected(h.tool().execute({}, { sessionID: "ses_root" }))).toContain("350K");
    await h.tool().execute({ requested: true }, { sessionID: "ses_root" });
    expect(h.compacts).toHaveLength(1);

    await h.push(stepEnded("ses_root", 360_000, "tool-calls"));
    const result = await h.tool().execute({}, { sessionID: "ses_root" });
    expect(result.content).toContain("if no children are running and no question is open");
    expect(h.compacts).toHaveLength(1);

    h.contexts.set("ses_root", [
      { type: "user" },
      { type: "assistant", content: [{ type: "tool", id: "q1", name: "question", state: { status: "completed" } }] },
    ]);
    await h.push(stepEnded("ses_root", 360_000, "stop"));
    expect(h.compacts).toHaveLength(1);

    h.contexts.set("ses_root", [
      { type: "user" },
      { type: "assistant", content: [{ type: "tool", id: "q1", name: "question", state: { status: "completed" } }] },
      { type: "synthetic", metadata: { source: "question", callID: "q1", state: "answered" } },
    ]);
    await h.tool().execute({}, { sessionID: "ses_root" });
    await h.push({ type: "session.execution.succeeded", data: { sessionID: "ses_root" } });
    await h.push(stepEnded("ses_root", 360_000, "stop"));
    expect(h.compacts).toHaveLength(1);

    await h.tool().execute({}, { sessionID: "ses_root" });
    await h.push(stepEnded("ses_root", 360_000, "length"));
    expect(h.compacts).toHaveLength(2);
  } finally {
    stop();
  }
});

test("hasImages detects image media parts and image tool-result file items only", () => {
  expect(hasImages([userMsg("m1", "plain text")])).toBe(false);
  expect(
    hasImages([
      { id: "m2", role: "user", content: [{ type: "media", media: { mediaType: "application/pdf", data: "..." } }] },
    ]),
  ).toBe(false);
  expect(
    hasImages([
      {
        id: "m3",
        role: "tool",
        content: [
          {
            type: "tool-result",
            result: { type: "content", value: [{ type: "file", mime: "application/pdf", uri: "data:..." }] },
          },
        ],
      },
    ]),
  ).toBe(false);
  expect(
    hasImages([
      { id: "m4", role: "user", content: [{ type: "media", media: { mediaType: "image/png", data: "..." } }] },
    ]),
  ).toBe(true);
  expect(
    hasImages([
      { id: "m5", role: "user", content: [{ type: "media", media: { mediaType: "IMAGE/WEBP", data: "..." } }] },
    ]),
  ).toBe(true);
  expect(
    hasImages([
      {
        id: "m6",
        role: "tool",
        content: [
          {
            type: "tool-result",
            result: {
              type: "content",
              value: [
                { type: "text", text: "screenshot" },
                { type: "file", mime: "image/jpeg", uri: "data:image/jpeg;base64,abc" },
              ],
            },
          },
        ],
      },
    ]),
  ).toBe(true);
});

test("compaction hook passes pre-compaction image presence into root checkpoints", async () => {
  const h = createHarness();
  const now = Date.now();
  h.sessions.set("ses_root", {
    id: "ses_root",
    location: { directory: "/tmp" },
    time: { created: now, updated: now },
  });
  const stop = await h.start();
  try {
    const model = { providerID: "anthropic", id: "claude-opus-5-5" };
    const plain: CompactionEvent = {
      sessionID: "ses_root",
      model,
      system: [],
      messages: [userMsg("m1", "no images here")],
    };
    await h.compactionHook()(plain);
    expect(plain.result?.summary).toContain("# Checkpoint");
    expect(plain.result?.summary).not.toContain("image attachments");

    const withImage: CompactionEvent = {
      sessionID: "ses_root",
      model,
      system: [],
      messages: [
        {
          id: "m2",
          role: "tool",
          content: [
            {
              type: "tool-result",
              result: {
                type: "content",
                value: [{ type: "file", mime: "image/png", uri: "data:image/png;base64,aa" }],
              },
            },
          ],
        },
      ],
    };
    await h.compactionHook()(withImage);
    expect(withImage.result?.summary).toContain("Pre-compaction turns included image attachments");
  } finally {
    stop();
  }
});

test("skips workflow-end auto-compaction on closed session tags while keeping open sessions working", async () => {
  const h = createHarness();
  const now = Date.now();
  const model = { providerID: "anthropic", id: "claude-opus-5-5" };
  h.sessions.set("ses_root", {
    id: "ses_root",
    title: "[CLOSED] Finished task",
    location: { directory: "/repo" },
    model,
    time: { created: now, updated: now },
  });
  const stop = await h.start();
  try {
    await h.afterHook()({
      tool: "workflow",
      status: "completed",
      sessionID: "ses_root",
      input: { end: true },
      result: { content: "ended" },
    });
    await h.push(stepEnded("ses_root", 450_000, "stop"));
    expect(h.compacts).toHaveLength(0);

    h.sessions.set("ses_root", {
      id: "ses_root",
      title: "[FIX] Still open",
      location: { directory: "/repo" },
      model,
      time: { created: now, updated: now },
    });
    await h.afterHook()({
      tool: "workflow",
      status: "completed",
      sessionID: "ses_root",
      input: { end: true },
      result: { content: "ended" },
    });
    await h.push(stepEnded("ses_root", 450_000, "stop"));
    expect(h.compacts).toHaveLength(1);
  } finally {
    stop();
  }
});

test("refuses unrequested compact tool call on closed root tags while allowing requested: true", async () => {
  const h = createHarness();
  const now = Date.now();
  const model = { providerID: "anthropic", id: "claude-opus-5-5" };
  h.sessions.set("ses_root", {
    id: "ses_root",
    title: "[CLOSED] Finished task",
    location: { directory: "/repo" },
    model,
    time: { created: now, updated: now },
  });
  const stop = await h.start();
  try {
    await h.push(stepEnded("ses_root", 400_000, "tool-calls"));
    const reason = await rejected(h.tool().execute({}, { sessionID: "ses_root" }));
    expect(reason).toContain("closed");
    expect(reason).toContain("requested: true");
    expect(h.compacts).toHaveLength(0);

    await h.tool().execute({ requested: true }, { sessionID: "ses_root" });
    expect(h.compacts).toHaveLength(1);
  } finally {
    stop();
  }
});
