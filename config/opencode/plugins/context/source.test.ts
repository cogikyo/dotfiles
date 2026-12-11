import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agentOf, preview } from "./source.ts";

let root = "";

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true });
  root = mkdtempSync("/tmp/opencode/context-source-test.");
  writeFileSync(path.join(root, "opus.md"), "Opus rules");
  writeFileSync(path.join(root, "neon.md"), "Neon rules");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

type Session = Parameters<typeof preview>[0];
type Turn = Parameters<typeof preview>[2][number];

const collab = { id: "collab", mode: "primary", hidden: false, model: { id: "claude-opus-5-5" } };
const build = { id: "build/general", mode: "subagent", hidden: false, model: { id: "gemini-4-neon" } };
const agents = [collab, build];
const reply = (id: string) => ({ type: "assistant", model: { id } });
const rows = (session: Session, turns: Turn[] = [], list: Parameters<typeof preview>[1] = agents) =>
  preview(session, list, turns, root).map((rule) => rule.label);

describe("agentOf", () => {
  test("a root session without an agent uses the selectable default", () => {
    expect(agentOf({}, agents)?.id).toBe("collab");
    expect(agentOf({}, [build])).toBeUndefined();
    expect(agentOf({}, [{ ...collab, hidden: true }])).toBeUndefined();
  });

  test("child sessions never inherit the default", () => {
    expect(agentOf({ parentID: "ses_parent" }, agents)).toBeUndefined();
  });

  test("an explicit agent wins even before the list syncs", () => {
    expect(agentOf({ agent: "build/general" }, agents)?.id).toBe("build/general");
    expect(agentOf({ agent: "collab" }, [])).toEqual({ id: "collab" });
  });
});

describe("preview", () => {
  test("follows the session's selected model as it switches", () => {
    expect(rows({ agent: "collab", model: { id: "claude-opus-5-5" } })).toEqual(["collab/opus.md"]);
    expect(rows({ agent: "collab", model: { id: "gemini-4-neon" } }, [reply("claude-opus-5-5")])).toEqual([
      "collab/neon.md",
    ]);
  });

  test("a default root session previews the default agent's configured model", () => {
    expect(rows({})).toEqual(["collab/opus.md"]);
    expect(rows({ parentID: "ses_parent" })).toEqual([]);
  });

  test("prefers the agent's model over the latest reply, like the host", () => {
    expect(rows({ agent: "collab" }, [reply("gemini-4-neon")])).toEqual(["collab/opus.md"]);
  });

  test("falls back to the latest reply when the agent has no model", () => {
    const turns = [reply("claude-opus-5-5"), { type: "user" }, reply("gemini-4-neon"), { type: "user" }];
    expect(rows({ agent: "collab" }, turns, [{ ...collab, model: undefined }])).toEqual(["collab/neon.md"]);
  });

  test("shows nothing for other agents or unmatched models", () => {
    expect(rows({ agent: "build/general", model: { id: "claude-opus-5-5" } })).toEqual([]);
    expect(rows({ agent: "collab", model: { id: "gpt-6.2-astra" } })).toEqual([]);
  });

  test("shows every match so a double match is visible", () => {
    writeFileSync(path.join(root, "claude.md"), "Claude rules");
    expect(rows({ agent: "collab", model: { id: "claude-opus-5-5" } })).toEqual(["collab/claude.md", "collab/opus.md"]);
  });
});
