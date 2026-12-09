import { describe, expect, test } from "bun:test";
import { SYSTEM_IDENTITY } from "./claude-auth/transforms.js";
import { type Draft, freezing, type Turn } from "./freeze.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const roster = "\n\nAvailable subagents:\n- build/general: builds";

function draft(prompt: string | undefined, listing: string | undefined, head = "hello"): Draft {
  return {
    model: "claude-opus-5-5",
    system: [
      { type: "text", text: SYSTEM_IDENTITY },
      { type: "text", text: prompt ?? "default prompt" },
      { type: "text", text: "# Your Model" },
    ],
    tools: [{ name: "subagent", description: `Run a subagent.${listing ?? ""}` }],
    messages: [{ role: "user", content: head }],
  };
}

function turn(source: string | undefined, kind = "primary"): Turn {
  return { sessionID: "s", kind, agent: "a", account: "anthropic-personal", ttl: 60_000, source };
}

const texts = (sent: Draft) => sent.system.map((entry) => entry.text);
const description = (sent: Draft) => sent.tools?.[0]?.description;

describe("freeze", () => {
  test("a cold request publishes only when committed", () => {
    const freeze = freezing(() => {});
    freeze(draft("old", roster), turn("old"), NOW);
    const next = freeze(draft("new", roster), turn("new"), NOW + 1);
    expect(texts(next.draft)[1]).toBe("new");
  });

  test("a committed snapshot freezes prompt and roster while warm", () => {
    const freeze = freezing(() => {});
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    const next = freeze(draft("new", "\n\nAvailable subagents:\n- other"), turn("new"), NOW + 1);
    expect(texts(next.draft)[1]).toBe("old");
    expect(description(next.draft)).toBe(`Run a subagent.${roster}`);
  });

  test("an older response cannot overwrite a newer commit", () => {
    const freeze = freezing(() => {});
    const early = freeze(draft("one", roster), turn("one"), NOW);
    const late = freeze(draft("two", roster), turn("two"), NOW + 1);
    late.commit(NOW + 1);
    early.commit(NOW);
    expect(texts(freeze(draft("three", roster), turn("three"), NOW + 2).draft)[1]).toBe("two");
  });

  test("non-primary requests reuse a warm snapshot without writing it", () => {
    const freeze = freezing(() => {});
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    const compaction = freeze(draft("new", roster), turn("new", "compaction"), NOW + 1);
    expect(texts(compaction.draft)[1]).toBe("old");
    const flattened = freeze(draft("new", roster, "checkpoint"), turn("new", "compaction"), NOW + 2);
    expect(texts(flattened.draft)[1]).toBe("new");
    flattened.commit(NOW + 2);
    expect(texts(freeze(draft("new", roster), turn("new"), NOW + 3).draft)[1]).toBe("old");
  });

  test("an emptied roster keeps the held listing", () => {
    const freeze = freezing(() => {});
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    expect(description(freeze(draft("old", undefined), turn("old"), NOW + 1).draft)).toBe(`Run a subagent.${roster}`);
  });

  test("a request without the verified agent prompt stays untouched", () => {
    const freeze = freezing(() => {});
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    const sent = freeze(draft(undefined, roster), turn(undefined), NOW + 1).draft;
    expect(texts(sent)).toEqual([SYSTEM_IDENTITY, "default prompt", "# Your Model"]);
  });

  test("an expired snapshot refreshes", () => {
    const freeze = freezing(() => {});
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    expect(texts(freeze(draft("new", roster), turn("new"), NOW + 60_000).draft)[1]).toBe("new");
  });
});
