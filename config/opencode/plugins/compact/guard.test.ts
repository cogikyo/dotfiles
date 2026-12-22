import { describe, expect, test } from "bun:test";
import {
  askedQuestion,
  checkCompact,
  runningChildren,
  shouldConclude,
  type ChildInfo,
  type TurnMessage,
} from "./guard.ts";
import { ladder } from "./limits.ts";
import { nudge } from "./nudge.ts";

const CLAUDE = { providerID: "anthropic", id: "claude-opus-5-5" };
const OPENAI = { providerID: "openai", id: "gpt-5.4" };
const GEMINI = { providerID: "agy", id: "gemini-4-neon" };

function child(extra: {
  id: string;
  agent?: string;
  lane?: string;
  closed?: number;
  busy?: number;
  idle?: number;
  outcome?: "succeeded" | "failed" | "interrupted";
}): ChildInfo {
  const metadata: Record<string, unknown> = {};
  if (extra.lane !== undefined) metadata.lane = extra.lane;
  if (extra.closed !== undefined) metadata.closed = extra.closed;
  return {
    id: extra.id,
    agent: extra.agent,
    metadata,
    outcome: extra.outcome,
    time: {
      created: Date.now() - 10_000,
      updated: Date.now(),
      ...(extra.busy !== undefined ? { busy: extra.busy } : {}),
      ...(extra.idle !== undefined ? { idle: extra.idle } : {}),
    },
  } as unknown as ChildInfo;
}

function assistantTool(name: string, status: string, id = "call_1"): TurnMessage {
  return { type: "assistant", content: [{ type: "tool", id, name, state: { status } }] };
}

function settledQuestion(callID: string, state = "answered"): TurnMessage {
  return { type: "synthetic", metadata: { source: "question", callID, state } };
}

describe("runningChildren", () => {
  test("detects both running named lanes and running unnamed one-shots", () => {
    const now = Date.now();
    const list = [
      child({ id: "ses_lane", agent: "build/general", lane: "compact-plugins", busy: now }),
      child({ id: "ses_oneshot", agent: "scout/code", busy: now }),
      child({ id: "ses_closed", agent: "build/patch", lane: "done-lane", closed: now, busy: now }),
      child({ id: "ses_idle", agent: "scout/code", busy: now - 500, idle: now, outcome: "succeeded" }),
      child({ id: "ses_stale", agent: "scout/code", busy: performance.timeOrigin - 5_000 }),
    ];
    expect(runningChildren(list).map((entry) => entry.id)).toEqual(["ses_lane", "ses_oneshot"]);
  });
});

describe("askedQuestion", () => {
  test("detects unsettled non-error question calls and ignores answered/settled continuations", () => {
    expect(askedQuestion([{ type: "user" }, assistantTool("question", "completed", "q1")])).toBe(true);
    expect(askedQuestion([{ type: "user" }, assistantTool("question", "running", "q1")])).toBe(true);
    expect(askedQuestion([{ type: "user" }, assistantTool("question", "error", "q1")])).toBe(false);
    expect(
      askedQuestion([
        { type: "user" },
        assistantTool("question", "completed", "q1"),
        settledQuestion("q1", "answered"),
        assistantTool("shell", "completed", "s1"),
      ]),
    ).toBe(false);
    expect(
      askedQuestion([
        { type: "user" },
        assistantTool("question", "completed", "q1"),
        settledQuestion("q1", "dismissed"),
      ]),
    ).toBe(false);
    expect(
      askedQuestion([
        { type: "user" },
        assistantTool("question", "completed", "q1"),
        { type: "synthetic", metadata: { source: "question", state: "check", messageID: "m1" } },
      ]),
    ).toBe(true);
    expect(
      askedQuestion([
        { type: "user" },
        assistantTool("question", "completed", "q1"),
        settledQuestion("q1", "answered"),
        assistantTool("question", "completed", "q2"),
      ]),
    ).toBe(true);
    expect(
      askedQuestion([
        { type: "user" },
        assistantTool("question", "completed", "q1"),
        { type: "idle" },
        { type: "synthetic" },
        assistantTool("shell", "completed", "s1"),
      ]),
    ).toBe(false);
  });
});

describe("checkCompact", () => {
  test("refuses root compaction with running lane, unnamed one-shot, or unsettled question", () => {
    const now = Date.now();
    const laneMsg = checkCompact({
      root: true,
      tokens: 400_000,
      model: CLAUDE,
      children: [child({ id: "ses_lane", agent: "build/general", lane: "api", busy: now })],
      messages: [],
    });
    expect(laneMsg).toContain("api");
    expect(laneMsg).toContain("ses_lane");

    const oneshotMsg = checkCompact({
      root: true,
      tokens: 400_000,
      model: CLAUDE,
      children: [child({ id: "ses_one", agent: "scout/code", busy: now })],
      messages: [],
    });
    expect(oneshotMsg).toContain("scout/code");
    expect(oneshotMsg).toContain("ses_one");

    const questionMsg = checkCompact({
      root: true,
      tokens: 400_000,
      model: CLAUDE,
      children: [],
      messages: [{ type: "idle" }, { type: "user" }, assistantTool("question", "completed", "q1")],
    });
    expect(questionMsg).toContain("question");

    expect(
      checkCompact({
        root: true,
        tokens: 400_000,
        model: CLAUDE,
        children: [],
        messages: [{ type: "user" }, assistantTool("question", "completed", "q1"), settledQuestion("q1", "answered")],
      }),
    ).toBeUndefined();

    expect(
      checkCompact({
        root: true,
        requested: true,
        tokens: 400_000,
        model: CLAUDE,
        children: [child({ id: "ses_one", agent: "scout/code", busy: now })],
        messages: [assistantTool("question", "completed", "q1")],
      }),
    ).toBeUndefined();
  });
});

describe("shouldConclude", () => {
  test("auto-compacts at workflow end by target vs compact mode and blocks on running child or unsettled question", () => {
    const now = Date.now();
    expect(
      shouldConclude({ root: true, compacting: false, tokens: 399_999, model: CLAUDE, children: [], messages: [] }),
    ).toBe(false);
    expect(
      shouldConclude({ root: true, compacting: false, tokens: 400_000, model: CLAUDE, children: [], messages: [] }),
    ).toBe(true);
    expect(
      shouldConclude({ root: true, compacting: false, tokens: 360_000, model: OPENAI, children: [], messages: [] }),
    ).toBe(true);
    expect(
      shouldConclude({ root: true, compacting: false, tokens: 450_000, model: GEMINI, children: [], messages: [] }),
    ).toBe(false);
    expect(
      shouldConclude({
        root: true,
        compacting: false,
        tokens: 360_000,
        model: CLAUDE,
        mode: "compact",
        children: [],
        messages: [],
      }),
    ).toBe(true);
    expect(
      shouldConclude({
        root: true,
        compacting: false,
        tokens: 340_000,
        model: CLAUDE,
        mode: "compact",
        children: [],
        messages: [],
      }),
    ).toBe(false);
    expect(
      shouldConclude({
        root: true,
        compacting: false,
        tokens: 500_000,
        model: CLAUDE,
        children: [child({ id: "ses_one", agent: "scout/code", busy: now })],
        messages: [],
      }),
    ).toBe(false);
    expect(
      shouldConclude({
        root: true,
        compacting: false,
        tokens: 500_000,
        model: CLAUDE,
        children: [],
        messages: [assistantTool("question", "completed", "q1")],
      }),
    ).toBe(false);
  });
});

describe("nudge nativeClose gate", () => {
  test("gates native auto-compaction warning on nativeClose", () => {
    const claude = ladder(CLAUDE);
    const gemini = ladder(GEMINI);
    const claudeUrge = nudge("ses_root", claude.levels[1], claude, false);
    const geminiUrge = nudge("ses_root", gemini.levels[1], gemini, false);
    expect(claudeUrge).toContain("Native auto-compaction runs mid-turn if context keeps growing.");
    expect(geminiUrge).not.toContain("Native auto-compaction runs mid-turn if context keeps growing.");
  });
});
