import { Effect, type Schema } from "effect";
import type { HookMessage } from "./nudge.ts";
import plugin from "./server.ts";

type Content = string | { type: string; text?: string }[];
type ContextEvent = { readonly sessionID: string; system: { type: string; text: string }[]; messages: HookMessage[] };
type AfterEvent = {
  tool: string;
  status: "completed";
  sessionID: string;
  input: unknown;
  result: { content?: Content; metadata?: Record<string, unknown> };
};
type ToolDef = {
  input: Schema.Codec<Record<string, unknown>>;
  execute: (input: Record<string, unknown>, context: { sessionID: string }) => Promise<{ content: string }>;
};
type Session = { id: string; parentID?: string; title?: string; time: { created: number; archived?: number } };

export const ISSUE = "https://git.linecode.dev/LeadPier/management/issues/88";
export const SILENT = "Do not reply to, acknowledge, or mention this note to the user.";
const notFound = () => Object.assign(new Error("missing"), Object.fromEntries([["_tag", "Session.NotFoundError"]]));

type Event = { readonly type: string; readonly data?: unknown; readonly location?: unknown };

function stream() {
  const queue: Event[] = [];
  let wake: ((result: IteratorResult<Event>) => void) | undefined;
  let closed = false;
  const iterable: AsyncIterable<Event> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const value = queue.shift();
        if (value) return Promise.resolve({ value, done: false });
        if (closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (wake = resolve));
      },
    }),
  };
  const push = async (event: Event) => {
    if (wake) wake({ value: event, done: false });
    else queue.push(event);
    wake = undefined;
    await Bun.sleep(15);
  };
  const close = () => {
    closed = true;
    wake?.({ value: undefined, done: true });
  };
  return { iterable, push, close };
}

function storage(kv: Map<string, unknown>) {
  return {
    get: async (key: string) => kv.get(key),
    set: async (key: string, value: unknown) => void kv.set(key, value),
    remove: async (key: string) => void kv.delete(key),
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...kv].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  };
}

export function harness(seed: Record<string, unknown> = {}) {
  const kv = new Map(Object.entries(seed));
  const sessions = new Map<string, Session>();
  const contexts = new Map<string, unknown[]>();
  const events = stream();
  const hooks: { context?: (event: ContextEvent) => Promise<void>; after?: (event: AfterEvent) => Promise<void> } = {};
  const tools: { artifact?: ToolDef } = {};
  const rpc: { bindings?: (input: { roots: readonly string[] }) => Promise<Record<string, string>> } = {};
  const emitted: string[] = [];
  const ctx = {
    location: { directory: "/repo" },
    storage: storage(kv),
    rpc: {
      register: async (_api: unknown, handlers: typeof rpc) => {
        Object.assign(rpc, handlers);
        return { events: { emit: async (name: string) => void emitted.push(name) } };
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID) ?? Promise.reject(notFound()),
      context: async ({ sessionID }: { sessionID: string }) => contexts.get(sessionID) ?? [],
      hook: async (name: string, fn: (event: ContextEvent) => Promise<void>) => void (hooks.context ??= fn),
    },
    tool: {
      transform: async (fn: (editor: { add: (def: ToolDef) => void }) => void) =>
        fn({ add: (def) => void (tools.artifact = def) }),
      hook: async (_name: string, fn: (event: AfterEvent) => Promise<void>) => void (hooks.after = fn),
    },
    event: {
      subscribe: ({ types }: { types: readonly string[] }) => ({
        async *[Symbol.asyncIterator]() {
          for await (const event of events.iterable) if (types.includes(event.type)) yield event;
        },
      }),
    },
  };
  const start = async () => {
    const dispose = await Effect.runPromise(Effect.promise(async () => Reflect.apply(plugin.setup, plugin, [ctx])));
    return () => {
      events.close();
      void dispose?.();
    };
  };
  return { kv, sessions, contexts, events, hooks, tools, ctx, rpc, emitted, start };
}

type Harness = ReturnType<typeof harness>;

export function root(h: Harness, id = "ses_root", patch: Partial<Session> = {}) {
  h.sessions.set(id, { id, time: { created: 0 }, ...patch });
}

export const user = (id: string, text: string): HookMessage => ({
  id,
  role: "user",
  content: [{ type: "text", text }],
});
export const reply = (id: string): HookMessage => ({ id, role: "assistant", content: [{ type: "text", text: "ok" }] });

export async function send(h: Harness, messages: HookMessage[], sessionID = "ses_root") {
  const event: ContextEvent = { sessionID, system: [], messages };
  await h.hooks.context?.(event);
  return event;
}

export function added(message: HookMessage | undefined) {
  return (message?.content ?? [])
    .slice(1)
    .map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""));
}

export async function call(
  h: Harness,
  tool: string,
  input: unknown,
  { content = "ok", sessionID = "ses_root" }: { content?: Content; sessionID?: string } = {},
) {
  const event: AfterEvent = { tool, status: "completed", sessionID, input, result: { content } };
  await h.hooks.after?.(event);
  return event.result.content;
}

export const ended = (h: Harness, sessionID = "ses_root") =>
  h.events.push({ type: "session.execution.succeeded", data: { sessionID } });

export async function run(h: Harness, body: () => Promise<void>) {
  const stop = await h.start();
  try {
    await body();
  } finally {
    stop();
  }
}

const here = { directory: "/repo" };
export const compaction = (h: Harness, phase: "started" | "ended" | "failed", sessionID = "ses_root") =>
  h.events.push({ type: `session.compaction.${phase}`, location: here, data: { sessionID } });

export async function drain(h: Harness, epoch: string) {
  h.contexts.set("ses_root", [{ type: "compaction", id: epoch }]);
  await compaction(h, "started");
  await compaction(h, "ended");
  await ended(h);
}
