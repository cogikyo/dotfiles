import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { Effect } from "effect";
import { api } from "./rpc.ts";
import { slot } from "./rules.ts";
import plugin from "./server.ts";

type Handlers = {
  state: (input: { sessionID: string }) => Promise<{ files?: readonly string[] }>;
  sent: (input: { sessionID: string; agent: string; files: readonly string[] }) => Promise<object>;
};
type Event = {
  sessionID: string;
  agent: string;
  model: { id: string; providerID: string };
  system: { type: string; text: string }[];
};

async function load() {
  const storage = new Map<string, unknown>();
  const emitted: unknown[] = [];
  let handlers: Handlers | undefined;
  let context: ((event: Event) => Promise<void>) | undefined;
  const ctx = {
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
    },
    rpc: {
      register: async (_api: unknown, given: Handlers) => {
        handlers = given;
        return { events: { emit: async (_name: string, data: unknown) => void emitted.push(data) } };
      },
    },
    session: {
      hook: async (name: string, fn: (event: Event) => Promise<void>) => {
        if (name === "context") context = fn;
      },
    },
  } as unknown as Plugin.Context;
  await Effect.runPromise(Effect.promise(async () => plugin.setup(ctx)));
  if (!handlers || !context) throw new Error("collab plugin did not register");
  return { storage, emitted, handlers, context };
}

const event = (agent: string, providerID = "openai"): Event => ({
  sessionID: "ses_a",
  agent,
  model: { id: "grok-5", providerID },
  system: [],
});
const validate = (input: unknown) => api.methods.sent.input["~standard"].validate(input);

describe("collab server", () => {
  test("a reported file list is stored once and announced once", async () => {
    const { emitted, handlers } = await load();
    expect(await handlers.state({ sessionID: "ses_a" })).toEqual({});
    await handlers.sent({ sessionID: "ses_a", agent: "collab", files: ["collab/opus.md"] });
    await handlers.sent({ sessionID: "ses_a", agent: "collab", files: ["collab/opus.md"] });
    expect(await handlers.state({ sessionID: "ses_a" })).toEqual({ files: ["collab/opus.md"] });
    expect(emitted).toEqual([{ sessionID: "ses_a" }]);
  });

  test("an empty sent turn replaces a stale list after failover", async () => {
    const { handlers } = await load();
    await handlers.sent({ sessionID: "ses_a", agent: "collab", files: ["collab/opus.md"] });
    await handlers.sent({ sessionID: "ses_a", agent: "collab", files: [] });
    expect(await handlers.state({ sessionID: "ses_a" })).toEqual({ files: [] });
  });

  test("a collab turn that sent nothing is recorded apart from no turn yet", async () => {
    const { storage, handlers, context } = await load();
    await context(event("build/general"));
    expect(storage.size).toBe(0);
    const sent = event("collab");
    await context(sent);
    expect(sent.system).toEqual([]);
    expect(await handlers.state({ sessionID: "ses_a" })).toEqual({ files: [] });
  });

  test("Claude accounts get a slot and leave the sent list to the Anthropic plugin", async () => {
    const { storage, context } = await load();
    const sent = event("collab", "anthropic-personal");
    await context(sent);
    expect(sent.system).toEqual([{ type: "text", text: slot }]);
    expect(storage.size).toBe(0);
    const other = event("build/general", "anthropic");
    await context(other);
    expect(other.system).toEqual([]);
  });

  test("the sent RPC rejects labels outside collab/", () => {
    for (const label of ["collab/../../etc/passwd", "collab/a/b.md", "collab/x.txt", "collab/a\nb.md"])
      expect(validate({ sessionID: "ses_a", agent: "collab", files: [label] })).toHaveProperty("issues");
    expect(validate({ sessionID: "ses_a", agent: "collab", files: ["collab/..md"] })).not.toHaveProperty("issues");
  });

  test("a malformed or unsafe stored value reads as no record", async () => {
    const { storage, handlers } = await load();
    storage.set("sent/ses_a", { files: "collab/opus.md" });
    expect(await handlers.state({ sessionID: "ses_a" })).toEqual({});
    storage.set("sent/ses_a", ["collab/opus.md", "collab/../../etc/passwd"]);
    expect(await handlers.state({ sessionID: "ses_a" })).toEqual({});
  });
});
