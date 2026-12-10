import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { gemini } from "../gemini/schema.ts";
import { mailable } from "../mail/mail.ts";
import plugin from "./server.ts";
import { retag, revise, tag } from "./tags.ts";

type MockSession = {
  id: string;
  parentID?: string;
  title?: string;
  time: { created: number };
};

type ToolDef = {
  name: string;
  input: Schema.Codec<unknown>;
  execute: (
    input: Record<string, unknown>,
    context: { sessionID: string; signal: AbortSignal },
  ) => Promise<{ output: { sessionID: string; title: string }; content: string }>;
};

async function rejection(work: Promise<unknown>) {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function setupTagTool(initial: MockSession[]) {
  const store = new Map(initial.map((session) => [session.id, { ...session }]));
  const updates: { sessionID: string; title: string }[] = [];
  let registered: ToolDef | undefined;

  const ctx = {
    app: { channel: "local" },
    rpc: { register: async () => undefined },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const found = store.get(sessionID);
        if (!found) throw new Error(`missing session ${sessionID}`);
        return { ...found };
      },
      update: async ({ sessionID, title }: { sessionID: string; title: string }) => {
        const found = store.get(sessionID);
        if (!found) throw new Error(`missing session ${sessionID}`);
        found.title = title;
        updates.push({ sessionID, title });
      },
      hook: async () => undefined,
    },
    event: { subscribe: async function* () {} },
    tool: {
      transform: async (fn: (editor: { add: (def: ToolDef) => void }) => void) => {
        fn({
          add(def) {
            if (def.name === "session_tag") registered = def;
          },
        });
      },
    },
  };

  const setup = Reflect.get(plugin, "setup");
  if (typeof setup !== "function") throw new Error("sessions plugin has no setup function");
  await Effect.runPromise(Effect.promise(() => Promise.resolve(Reflect.apply(setup, plugin, [ctx]))));
  if (!registered) throw new Error("session_tag tool was not registered");
  return { tool: registered, store, updates };
}

describe("sessions/tags", () => {
  test("never parses [OPEN] as a title tag", () => {
    expect(tag("[OPEN] Probe")).toBeUndefined();
    expect(tag("[CLOSED,FIX] Probe")).toEqual({ state: "closed", flags: ["fix"] });
  });

  test("reopens closed sessions while preserving flags and sticky refusals", () => {
    expect(retag("[CLOSED] Probe", revise(tag("[CLOSED] Probe"), { state: "open" }))).toBe("Probe");
    expect(retag("[CLOSED,FIX,ISSUES] Probe", revise(tag("[CLOSED,FIX,ISSUES] Probe"), { state: "open" }))).toBe(
      "[FIX,ISSUES] Probe",
    );
    expect(retag("[CLOSED,FIX,REFUSALS] Probe", revise(tag("[CLOSED,FIX,REFUSALS] Probe"), { state: "open" }))).toBe(
      "[FIX,REFUSALS] Probe",
    );
  });

  test("keeps omitted state unchanged", () => {
    expect(retag("[CLOSED,FIX] Probe", revise(tag("[CLOSED,FIX] Probe"), { flags: ["issues"] }))).toBe(
      "[CLOSED,ISSUES] Probe",
    );
    expect(retag("[FIX] Probe", revise(tag("[FIX] Probe"), { add: ["reviewme"] }))).toBe("[FIX,REVIEWME] Probe");
  });

  test("rejects reopening while todo is set unless todo is cleared explicitly", () => {
    expect(() => revise(tag("[CLOSED,FIX,TODO] Probe"), { state: "open" })).toThrow(/clear it explicitly/i);
    expect(() => revise(tag("[CLOSED,FIX] Probe"), { state: "open", add: ["todo"] })).toThrow(/clear it explicitly/i);
    expect(
      retag(
        "[CLOSED,FIX,TODO,REFUSALS] Probe",
        revise(tag("[CLOSED,FIX,TODO,REFUSALS] Probe"), { state: "open", flags: ["fix"] }),
      ),
    ).toBe("[FIX,REFUSALS] Probe");
    expect(retag("[CLOSED,TODO] Probe", revise(tag("[CLOSED,TODO] Probe"), { state: "open", flags: [] }))).toBe(
      "Probe",
    );
    expect(() => revise(undefined, { add: ["todo"] })).toThrow(/todo needs a state/i);
  });

  test("leaves archived and research sessions closed and rejects reopening them", () => {
    expect(() => revise(tag("[ARCHIVED] Probe"), { state: "open" })).toThrow(/only reopens closed sessions.*archived/i);
    expect(() => revise(tag("[ARCHIVED,TODO] Probe"), { state: "open" })).toThrow(
      /only reopens closed sessions.*archived/i,
    );
    expect(() => revise(tag("[RESEARCH] Probe"), { state: "open" })).toThrow(/only reopens closed sessions.*research/i);
  });

  test("treats reopening an open session as a no-op and rejects empty changes", () => {
    expect(retag("Probe", revise(tag("Probe"), { state: "open" }))).toBe("Probe");
    expect(retag("[FIX] Probe", revise(tag("[FIX] Probe"), { state: "open" }))).toBe("[FIX] Probe");
    expect(() => revise(tag("[CLOSED] Probe"), {})).toThrow(/pass state, flags, or add/i);
  });
});

describe("session_tag tool", () => {
  const signal = new AbortController().signal;

  test("decodes open and closing states and reduces cleanly for Gemini", async () => {
    const { tool } = await setupTagTool([]);
    const decode = Schema.decodeUnknownSync(tool.input);
    expect(decode({ state: "open" })).toEqual({ state: "open" });
    expect(decode({ state: "closed", flags: ["fix"] })).toEqual({ state: "closed", flags: ["fix"] });
    expect(decode({ flags: [] })).toEqual({ flags: [] });
    expect(() => decode({ state: null })).toThrow();
    expect(() => decode({ state: "active" })).toThrow();

    const reduced = gemini(tool.input);
    const props = reduced?.properties;
    const stateSchema = typeof props === "object" && props !== null ? Reflect.get(props, "state") : undefined;
    const allowed =
      typeof stateSchema === "object" && stateSchema !== null ? Reflect.get(stateSchema, "enum") : undefined;
    expect(allowed).toEqual(["closed", "archived", "research", "open"]);
  });

  test("reopens the same session ID, is idempotent, and restores mailability", async () => {
    const { tool, store, updates } = await setupTagTool([
      { id: "ses_uwidget", title: "[CLOSED,FIX] UWidget Notifications", time: { created: 1 } },
    ]);
    expect(mailable(store.get("ses_uwidget")!)).toBe(false);

    const first = await tool.execute({ state: "open" }, { sessionID: "ses_uwidget", signal });
    expect(first.output).toEqual({ sessionID: "ses_uwidget", title: "[FIX] UWidget Notifications" });
    expect(first.content).toStartWith("Tagged session ses_uwidget:");
    expect(updates).toHaveLength(1);
    expect(mailable(store.get("ses_uwidget")!)).toBe(true);

    const repeat = await tool.execute({ state: "open" }, { sessionID: "ses_uwidget", signal });
    expect(repeat.output).toEqual({ sessionID: "ses_uwidget", title: "[FIX] UWidget Notifications" });
    expect(repeat.content).toStartWith("Already tagged session ses_uwidget:");
    expect(updates).toHaveLength(1);
  });

  test("preserves caller, target, and refusals restrictions on reopen", async () => {
    const { tool, updates } = await setupTagTool([
      { id: "ses_root", title: "Root", time: { created: 1 } },
      { id: "ses_child", parentID: "ses_root", title: "Child", time: { created: 2 } },
      { id: "ses_hidden", title: "[CLOSED,REFUSALS] Private", time: { created: 3 } },
      { id: "ses_other", title: "[CLOSED] Other", time: { created: 4 } },
    ]);

    expect(
      await rejection(tool.execute({ sessionID: "ses_other", state: "open" }, { sessionID: "ses_child", signal })),
    ).toMatch(/only top-level sessions can tag sessions/i);

    expect(
      await rejection(tool.execute({ sessionID: "ses_child", state: "open" }, { sessionID: "ses_root", signal })),
    ).toMatch(/is a child session/i);

    expect(
      await rejection(tool.execute({ sessionID: "ses_hidden", state: "open" }, { sessionID: "ses_root", signal })),
    ).toMatch(/hidden from agents by the refusals flag/i);

    const selfReopen = await tool.execute({ state: "open" }, { sessionID: "ses_hidden", signal });
    expect(selfReopen.output).toEqual({ sessionID: "ses_hidden", title: "[REFUSALS] Private" });

    const otherReopen = await tool.execute(
      { sessionID: "ses_other", state: "open" },
      { sessionID: "ses_root", signal },
    );
    expect(otherReopen.output).toEqual({ sessionID: "ses_other", title: "Other" });
    expect(updates).toHaveLength(2);
  });

  test("writes nothing for an unchanged tag and refuses a title that would parse as another tag", async () => {
    const { tool, updates } = await setupTagTool([
      { id: "ses_untitled", time: { created: 1 } },
      { id: "ses_flags", title: "[ISSUES,FIX] Probe", time: { created: 2 } },
      { id: "ses_todo", title: "[CLOSED] [TODO] Probe", time: { created: 3 } },
      { id: "ses_research", title: "[CLOSED] [RESEARCH] Probe", time: { created: 4 } },
    ]);
    const kept = await Promise.all(
      ["ses_untitled", "ses_flags"].map((sessionID) => tool.execute({ state: "open" }, { sessionID, signal })),
    );
    for (const result of kept) expect(result.content).toStartWith("Already tagged session");
    const refused = await Promise.all(
      ["ses_todo", "ses_research"].map((sessionID) =>
        rejection(tool.execute({ state: "open" }, { sessionID, signal })),
      ),
    );
    for (const reason of refused) expect(reason).toMatch(/starts with another tag/i);
    expect(updates).toHaveLength(0);
  });
});
