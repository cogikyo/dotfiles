import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { block, file, isBlock, isLabel, labels, loaded, matches } from "./rules.ts";

let root = "";

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true });
  root = mkdtempSync("/tmp/opencode/collab-rules-test.");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const bad = [
  "collab/../../etc/passwd",
  "collab/../../etc/passwd.md",
  "collab/a/b.md",
  "collab/a\\b.md",
  "collab/.md",
  "collab/opus.txt",
  "collab/op\nus.md",
  "/etc/opus.md",
  "opus.md",
];

const write = (name: string, text: string) => writeFileSync(path.join(root, name), text);
const found = (agent: string, model: string) => loaded(agent, model, root).map((rule) => rule.label);

describe("matches", () => {
  test("stems match model IDs on token boundaries across versions", () => {
    expect(matches("opus", "claude-opus-5-5")).toBe(true);
    expect(matches("neon", "gemini-4-neon")).toBe(true);
    expect(matches("astra", "gpt-6.2-astra")).toBe(true);
    expect(matches("fable", "claude-fable-5-2")).toBe(true);
    expect(matches("opus", "anthropic/claude-opus-5-5:thinking")).toBe(true);
    expect(matches("Opus", "Claude-OPUS-5")).toBe(true);
    expect(matches("gpt-6.2", "gpt-6.2-astra")).toBe(true);
  });

  test("partial tokens do not match", () => {
    expect(matches("neo", "gemini-4-neon")).toBe(false);
    expect(matches("opus", "claude-opusx-5")).toBe(false);
    expect(matches("gpt-6.2", "gpt-612-astra")).toBe(false);
  });
});

describe("loaded", () => {
  test("a missing directory loads nothing", () => {
    expect(loaded("collab", "claude-opus-5-5", path.join(root, "absent"))).toEqual([]);
  });

  test("only the collab agent loads model files", () => {
    write("opus.md", "Opus rules");
    expect(found("collab", "claude-opus-5-5")).toEqual(["collab/opus.md"]);
    expect(found("build/general", "claude-opus-5-5")).toEqual([]);
    expect(loaded(undefined, "claude-opus-5-5", root)).toEqual([]);
    expect(loaded("collab", undefined, root)).toEqual([]);
  });

  test("every match loads in sorted order", () => {
    write("opus.md", "Opus rules");
    write("claude.md", "Claude rules");
    write("neon.md", "Neon rules");
    expect(found("collab", "claude-opus-5-5")).toEqual(["collab/claude.md", "collab/opus.md"]);
  });

  test("blank files, other extensions, and directories are skipped", () => {
    write(".md", "matches every model if loaded");
    write("opus.md", " \n\t\n");
    write("claude.txt", "not markdown");
    mkdirSync(path.join(root, "claude.md"));
    expect(found("collab", "claude-opus-5-5")).toEqual([]);
  });

  test("text is trimmed and edits apply on the next read", () => {
    write("opus.md", "\nfirst\n");
    expect(loaded("collab", "claude-opus-5-5", root)[0]?.text).toBe("first");
    write("opus.md", "second");
    write("claude.md", "added");
    expect(loaded("collab", "claude-opus-5-5", root).map((rule) => rule.text)).toEqual(["added", "second"]);
  });
});

describe("block", () => {
  test("formats one tagged section per file", () => {
    write("opus.md", "Opus rules");
    write("claude.md", "Claude rules");
    const text = block(loaded("collab", "claude-opus-5-5", root));
    expect(text).toBe(
      "Instructions from: collab/claude.md\nClaude rules\n\nInstructions from: collab/opus.md\nOpus rules",
    );
    expect(isBlock(text)).toBe(true);
  });

  test("nothing matched yields no block", () => {
    expect(block([])).toBeUndefined();
  });

  test("labels reads back every file a sent block carries", () => {
    write("opus.md", "Opus rules\n\nInstructions from: elsewhere");
    write("claude.md", "Claude rules");
    const system = [{ text: "prompt" }, { text: block(loaded("collab", "claude-opus-5-5", root)) }, {}];
    expect(labels(system)).toEqual(["collab/claude.md", "collab/opus.md"]);
    expect(labels([{ text: "prompt" }])).toEqual([]);
  });

  test("a label resolves to its file", () => {
    expect(file("collab/opus.md", root)).toBe(path.join(root, "opus.md"));
    expect(file("collab/..md", root)).toBe(path.join(root, "..md"));
  });

  test("labels outside collab/ resolve to nothing", () => {
    for (const label of bad) {
      expect(isLabel(label)).toBe(false);
      expect(file(label, root)).toBeUndefined();
    }
  });

  test("a sent block's labels drop anything that is not a direct collab file", () => {
    const text = "Instructions from: collab/opus.md\nok\n\nInstructions from: collab/../../etc/passwd.md\nbad";
    expect(labels([{ text }])).toEqual(["collab/opus.md"]);
  });

  test("host instruction blocks are not collab blocks", () => {
    expect(isBlock("Instructions from: /home/user/AGENTS.md\n# Soul")).toBe(false);
    expect(isBlock(undefined)).toBe(false);
  });
});
