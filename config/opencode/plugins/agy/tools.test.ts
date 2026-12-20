import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { catalog } from "./tools.ts";

const empty = Schema.Struct({});

function mockContext(
  tools: Array<{
    id: string;
    description: string;
    input: unknown;
    options?: { codemode?: boolean; permission?: string };
  }>,
) {
  return {
    tool: { list: async () => tools },
    session: { get: async () => ({ permissions: [] }) },
    agent: {
      get: async () => ({
        data: { permissions: [{ action: "blocked_tool", resource: "*", effect: "deny" }] },
      }),
    },
  };
}

const owner = { session: "ses_1", agent: "collab", directory: "/tmp/opencode" };

describe("agy/tools catalog", () => {
  test("lists Collab's directly offered shell and subagent, keeping Code Mode tools inside execute", async () => {
    const ctx = mockContext([
      { id: "shell", description: "run shell", input: empty },
      { id: "subagent", description: "base subagent", input: empty, options: { codemode: false } },
      { id: "opencode_sessions", description: "sessions query", input: empty, options: { codemode: true } },
      { id: "usage_status", description: "usage status", input: empty },
      { id: "blocked_tool", description: "denied", input: empty },
    ]);

    const listed = await catalog(
      ctx,
      owner,
      new Set(["shell", "subagent", "blocked_tool", "execute"]),
      new Map([
        ["subagent", "subagent with available agents"],
        ["execute", "run code mode"],
      ]),
    );

    expect(listed.map((tool) => tool.name)).toEqual(["shell", "subagent", "execute"]);
    expect(listed.find((tool) => tool.name === "subagent")?.description).toBe("subagent with available agents");
    expect(listed.find((tool) => tool.name === "execute")?.description).toBe("run code mode");
  });

  test("lists tools directly offered when Code Mode is off while hiding web_fetch", async () => {
    const ctx = mockContext([
      { id: "opencode_sessions", description: "sessions query", input: empty, options: { codemode: true } },
      { id: "web_fetch", description: "duplicate fetch", input: empty, options: { codemode: true } },
    ]);

    const listed = await catalog(ctx, owner, new Set(["opencode_sessions", "web_fetch"]), new Map());

    expect(listed.map((tool) => tool.name)).toEqual(["opencode_sessions"]);
  });
});
