import { Effect, type Schema } from "effect";
import type { HookMessage } from "./tracker.ts";
import plugin from "./server.ts";

type ContextEvent = { readonly sessionID: string; system: { type: string; text: string }[]; messages: HookMessage[] };
type ToolDef = {
  input: Schema.Codec<Record<string, unknown>>;
  description: string;
  execute: (input: Record<string, unknown>, context: { sessionID: string }) => Promise<{ content: string }>;
};
type Session = {
  id: string;
  parentID?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  time: { created: number; archived?: number };
};

export const ISSUE = "https://git.linecode.dev/LeadPier/management/issues/88";
export const SILENT = "Do not reply to, acknowledge, or mention this note to the user.";
const notFound = () => Object.assign(new Error("missing"), Object.fromEntries([["_tag", "Session.NotFoundError"]]));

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
  const deleted: string[] = [];
  const hooks: { context?: (event: ContextEvent) => Promise<void>; tools: string[]; events: string[] } = {
    tools: [],
    events: [],
  };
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
      hook: async (name: string) => void hooks.tools.push(name),
    },
    event: {
      async *subscribe({ types }: { types: readonly string[] }) {
        hooks.events.push(...types);
        if (types.includes("session.deleted"))
          for (const sessionID of deleted) yield { type: "session.deleted", data: { sessionID } };
      },
    },
  };
  const start = async () => {
    const dispose = await Effect.runPromise(Effect.promise(async () => Reflect.apply(plugin.setup, plugin, [ctx])));
    return () => void dispose?.();
  };
  return { kv, sessions, contexts, deleted, hooks, tools, ctx, rpc, emitted, start };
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
  const head = messages[0];
  const part = head?.content[0];
  if (head?.role === "user" && !h.contexts.has(sessionID) && part && typeof part === "object" && "text" in part)
    h.contexts.set(sessionID, [{ type: "user", id: head.id, text: part.text }]);
  const event: ContextEvent = { sessionID, system: [], messages };
  await h.hooks.context?.(event);
  return event;
}

export function added(message: HookMessage | undefined) {
  return (message?.content ?? [])
    .slice(1)
    .map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""));
}

export async function run(h: Harness, body: () => Promise<void>) {
  const stop = await h.start();
  try {
    await body();
  } finally {
    stop();
  }
}
