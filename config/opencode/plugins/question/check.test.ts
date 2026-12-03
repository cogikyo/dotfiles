import { describe, expect, test } from "bun:test";
import { marker, review, waiting, type Turn } from "./check.ts";
import { anchors, clean } from "./fixtures.ts";

type Message = Turn["messages"][number];

let seq = 0;
const id = () => `msg_${++seq}`;

const user = (text = "go"): Message => ({ id: id(), type: "user", content: [{ type: "text", text }] });
const idle = (): Message => ({ id: id(), type: "idle" });
const compaction = (): Message => ({ id: id(), type: "compaction" });
const check = (): Message => ({ id: id(), type: "synthetic", metadata: { ...marker, messageID: "msg_0" } });
const note = (source: string): Message => ({ id: id(), type: "synthetic", metadata: { source } });
const reply = (text: string, agent = "collab"): Message => ({
  id: id(),
  type: "assistant",
  agent,
  content: [{ type: "text", text }],
});
const tool = (name: string, state: NonNullable<Message["content"]>[number]["state"]): Message => ({
  id: id(),
  type: "assistant",
  agent: "collab",
  content: [
    { type: "text", text: "Checking?" },
    { type: "tool", name, state },
  ],
});

const ASK = "Built it.\n\nShould I push it?";
const DONE = "Built and pushed.";

const turn = (messages: readonly Message[], extra: Partial<Turn> = {}): Turn => ({
  sessionID: "ses_a",
  session: { title: "WORK" },
  messages,
  background: [],
  ...extra,
});

const action = (messages: readonly Message[], extra?: Partial<Turn>) => review(turn(messages, extra)).action;

describe("waiting", () => {
  test("flags every ask that needed the user", () => {
    const needs = anchors.filter((anchor) => anchor.label === "user");
    expect(needs).toHaveLength(12);
    expect(needs.filter((anchor) => !waiting(anchor.text)).map((anchor) => anchor.n)).toEqual([]);
  });

  test("flags the declarative approval and the compaction ask", () => {
    expect([14, 15].map((n) => waiting(anchors[n - 1]?.text ?? ""))).toEqual([true, true]);
  });

  test("records coverage on all 23 anchors", () => {
    expect(anchors.map((anchor) => [anchor.n, waiting(anchor.text)])).toEqual(
      anchors.map((anchor) => [anchor.n, anchor.flags]),
    );
  });

  test("passes clean, quoted, fenced, linked, and relayed endings", () => {
    expect(clean.filter((text) => waiting(text))).toEqual([]);
  });

  test("reads only the closing prose", () => {
    expect(waiting("Should I push it?\n\nPushed.\n\nChecks pass.")).toBe(false);
    expect(waiting("Mailed #64 the trace.\n\nShould I push it?")).toBe(true);
  });
});

describe("review", () => {
  test("nudges a missed ask in the first turn", () => {
    expect(review(turn([user(), reply(ASK)]))).toEqual({ action: "nudge", messageID: expect.any(String) });
  });

  test("nudges only the current busy period", () => {
    expect(action([user(), reply(ASK), check(), reply(ASK), idle(), user(), reply(ASK)])).toBe("nudge");
    expect(action([user(), reply(ASK), idle(), user(), reply(DONE)])).toBe("skip");
  });

  test("warns once when the check's answer still asks in text", () => {
    expect(action([user(), reply(ASK), check(), reply(ASK)])).toBe("warn");
    expect(action([user(), reply(ASK), check(), reply(DONE)])).toBe("skip");
    expect(action([user(), reply(ASK), check(), reply(ASK), note("lanes"), reply(ASK)])).toBe("skip");
  });

  test("a queue receipt alone does not suppress the check", () => {
    const receipt = tool("question", { status: "completed", content: [{ type: "text", text: "Queued." }] });
    expect(action([user(), receipt, reply(ASK)])).toBe("nudge");
  });

  test("does not suppress on an answered or historical form", () => {
    const answered = tool("question", { status: "completed", content: [{ type: "text", text: "User answered" }] });
    expect(action([user(), answered, reply(ASK)])).toBe("nudge");
    expect(action([user(), reply(ASK), note("question"), reply(ASK)])).toBe("nudge");
  });

  test("leaves a manual terminal handoff alone", () => {
    const manual = tool("terminal", {
      status: "completed",
      content: [{ type: "text", text: "Run it" }],
      metadata: { choice: "manual" },
    });
    const ran = tool("terminal", {
      status: "completed",
      content: [{ type: "text", text: "Exit 0" }],
      metadata: { choice: "run" },
    });
    expect(action([user(), manual, reply(ASK)])).toBe("skip");
    expect(action([user(), ran, reply(ASK)])).toBe("nudge");
  });

  test("waits on its own running decider only", () => {
    const decider = { kind: "subagent", sessionID: "ses_a", agent: "verify/decide" };
    expect(action([user(), reply(ASK)], { background: [decider] })).toBe("skip");
    expect(action([user(), reply(ASK)], { background: [{ ...decider, sessionID: "ses_b" }] })).toBe("nudge");
    expect(action([user(), reply(ASK)], { background: [{ ...decider, agent: "build/general" }] })).toBe("nudge");
  });

  test("skips children, closed or archived sessions, and other agents", () => {
    expect(action([user(), reply(ASK)], { session: { parentID: "ses_p", title: "WORK" } })).toBe("skip");
    expect(action([user(), reply(ASK)], { session: { title: "[CLOSED] WORK" } })).toBe("skip");
    expect(action([user(), reply(ASK)], { session: { title: "[ARCHIVED] WORK" } })).toBe("skip");
    expect(action([user(), reply(ASK)], { session: { title: "[RESEARCH] WORK" } })).toBe("nudge");
    expect(action([user(), reply(ASK)], { session: { title: "WORK", time: { archived: 1 } } })).toBe("skip");
    expect(action([user(), reply(ASK, "build/general")])).toBe("skip");
  });

  test("holds when compaction hides the start of the busy period", () => {
    expect(action([compaction(), user(), reply(ASK)])).toBe("skip");
    expect(action([compaction(), idle(), user(), reply(ASK)])).toBe("nudge");
    expect(action([idle(), user(), compaction(), check(), reply(ASK)])).toBe("warn");
  });
});
