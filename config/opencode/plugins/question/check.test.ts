import { describe, expect, test } from "bun:test";
import { waitName } from "../sessions/park.ts";
import { link, ready, start, update } from "../workflow/state.ts";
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
const instructions = (): Message => ({
  id: id(),
  type: "synthetic",
  metadata: { instruction: { paths: ["/project/AGENTS.md"] } },
});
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
  session: { title: "Release Work" },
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
    expect(action([user(), reply(ASK), idle(), user(), reply(DONE)])).toBe("nudge");
  });

  test("warns once when the check's answer still asks in text", () => {
    expect(action([user(), reply(ASK), check(), reply(ASK)])).toBe("warn");
    expect(action([user(), reply(ASK), check(), reply(DONE)])).toBe("warn");
    expect(action([user(), reply(ASK), check(), reply(ASK), note("lanes"), reply(ASK)])).toBe("warn");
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

  test("only a job that will report to the root can hold its turn", () => {
    const decider = { kind: "subagent", sessionID: "ses_a", agent: "verify/decide" };
    expect(action([user(), reply(ASK)], { background: [decider] })).toBe("skip");
    expect(action([user(), reply(ASK)], { background: [{ ...decider, sessionID: "ses_b" }] })).toBe("nudge");
    expect(action([user(), reply(ASK)], { background: [{ ...decider, agent: "build/general" }] })).toBe("nudge");
    for (const kind of ["shell", "image", "video", "codemode"])
      expect(action([user(), reply(DONE)], { background: [{ kind, sessionID: "ses_a" }] })).toBe("skip");
  });

  test("skips children, closed or archived sessions, and other agents", () => {
    expect(action([user(), reply(ASK)], { session: { parentID: "ses_p", title: "WORK" } })).toBe("skip");
    expect(action([user(), reply(ASK)], { session: { title: "[CLOSED] WORK" } })).toBe("skip");
    expect(action([user(), reply(ASK)], { session: { title: "[ARCHIVED] WORK" } })).toBe("skip");
    expect(action([user(), reply(ASK)], { session: { title: "[RESEARCH] Work" } })).toBe("skip");
    expect(action([user(), reply(ASK)], { session: { title: "WORK", time: { archived: 1 } } })).toBe("skip");
    expect(action([user(), reply(ASK, "build/general")])).toBe("skip");
  });

  test("a fresh human decision after compaction starts a new check", () => {
    expect(action([compaction(), user(), reply(ASK)])).toBe("nudge");
    expect(action([compaction(), reply(ASK)])).toBe("skip");
    expect(action([compaction(), idle(), user(), reply(ASK)])).toBe("nudge");
    expect(action([idle(), user(), compaction(), check(), reply(ASK)])).toBe("warn");
  });
});

const flow = start(
  undefined,
  `Release
1 build/general openai/model: Prepare
2 self: Check rollout
  after: none
3 you: Approve release
  after: 2
4 gate: Verify
  after: 1, 3`,
);
const linked = link(flow, "ses_lane", 1);
const job = { kind: "subagent", sessionID: "ses_a", childSessionID: "ses_lane", agent: "build/general" };
const park = (wake: object) => ({
  session: {
    title: "Release Work",
    metadata: { park: { why: "reviews", next: "read", resume: true, at: 1, by: "ses_a", wake } },
  },
});
const wait = park({ kind: "wait", at: 10, timer: "aut_current", lapses: 0 });
const answer = (state: string, choice?: string): Message => ({
  id: id(),
  type: "synthetic",
  metadata: { source: "question", state, answers: [[choice]] },
});

describe("ordinary handoffs", () => {
  test("ending the workflow, committing or stating a blocker is not a handoff", () => {
    for (const text of [
      "That requires separate approval.",
      "Just your approval to ship.",
      "Done locally. Nothing was pushed or deployed.",
      "Waiting for a reply from PM.",
      "Committed.",
    ]) {
      const end = tool("workflow", { status: "completed", input: { end: true } });
      expect(action([user(), end, reply(text)])).toBe("nudge");
    }
  });

  test("only the current completed done handoff exempts a response", () => {
    for (const name of ["done", "mcp_opencode_done"]) {
      const done = tool(name, { status: "completed", metadata: { handoff: "done" } });
      expect(action([user(), done, reply(ASK)])).toBe("skip");
      expect(action([user(), check(), done, reply(DONE)])).toBe("skip");
      expect(action([user(), done, idle(), note("mail"), reply(DONE)])).toBe("nudge");
      expect(action([user(), done, user(), reply(DONE)])).toBe("nudge");
      expect(action([user(), tool(name, { status: "error", metadata: { handoff: "done" } }), reply(DONE)])).toBe(
        "nudge",
      );
      expect(action([user(), tool(name, { status: "completed" }), reply(DONE)])).toBe("nudge");
    }
  });

  test("a done notice ends its response; follow-up choices start a fresh decision, not a permanent exemption", () => {
    const done = tool("done", { status: "completed", metadata: { handoff: "done" } });
    const dismissed = { ...note("done"), metadata: { source: "done", state: "dismissed" } };
    const checked = [user(), reply(ASK), check(), done, reply(DONE)];
    expect(action([...checked, dismissed])).toBe("skip");
    expect(action([...checked, dismissed, idle(), note("mail"), reply(DONE)])).toBe("nudge");
    expect(action([...checked, dismissed, user(), reply(DONE)])).toBe("nudge");
    for (const state of ["recheck", "cleanup", "retro"]) {
      const choice = { ...note("done"), metadata: { source: "done", state } };
      expect(action([...checked, choice])).toBe("skip");
      expect(action([...checked, choice, reply(DONE)])).toBe("nudge");
      expect(action([...checked, choice, reply(DONE), check(), reply(DONE)])).toBe("warn");
      expect(action([...checked, choice, done, reply(DONE)])).toBe("skip");
    }
  });

  test("injected instructions neither split a response nor release a handoff", () => {
    expect(action([user(), reply(ASK), instructions()])).toBe("nudge");
    for (const handoff of [
      tool("done", { status: "completed", metadata: { handoff: "done" } }),
      tool("terminal", { status: "completed", metadata: { choice: "manual" } }),
      answer("dismissed"),
    ]) {
      const messages = [user(), handoff, instructions(), reply(DONE)];
      expect(action(messages, { flow })).toBe("skip");
      expect(action([...messages, note("subagent"), instructions(), reply(DONE)], { flow })).toBe("nudge");
    }
  });

  test("work released beside an active lane or active wait still needs a handoff", () => {
    for (const state of [{ background: [job] }, { ...wait, lanes: { ses_lane: "running" as const } }]) {
      const reviewWith = (extra: Partial<Turn>) => review(turn([user(), reply(DONE)], { ...state, ...extra }));
      expect(reviewWith({ flow: linked })).toMatchObject({ action: "nudge", ready: [2] });
      expect(reviewWith({ flow: update(linked, { done: [2] }) })).toMatchObject({ action: "nudge", steps: [3] });
      expect(reviewWith({ flow: update(linked, { done: [2, 3] }) })).toEqual({ action: "skip" });
    }
    expect(action([user(), reply(DONE)], { flow, ...park({ kind: "manual" }) })).toBe("skip");
    expect(action([user(), reply(ASK)], wait)).toBe("nudge");
  });

  test("only a lone self or gate step can be explained by a reporting job or a wait", () => {
    const shell = { kind: "shell", sessionID: "ses_a" };
    const self = update(linked, { done: [1] });
    const gate = update(linked, { done: [1, 2, 3] });
    const parallel = start(undefined, "Parallel\n1 self: Check CI\n2 gate: Review\n  after: none");
    for (const state of [wait, { background: [shell] }]) {
      const run = (extra: Partial<Turn>, text = "Waiting for CI.") =>
        review(turn([user(), reply(text)], { ...state, ...extra }));
      expect(run({ flow: self })).toEqual({ action: "skip" });
      expect(run({ flow: gate })).toEqual({ action: "skip" });
      expect(run({ flow: self }, ASK)).toEqual({ action: "nudge", messageID: expect.any(String) });
      expect(run({ flow: update(linked, { done: [1, 2] }) })).toMatchObject({ action: "nudge", steps: [3] });
      expect(run({ flow: parallel })).toMatchObject({ action: "nudge", ready: [1, 2] });
      expect(run({ flow })).toMatchObject({ action: "nudge", ready: [1, 2] });
      expect(run({ flow: update(flow, { done: [2, 3] }) })).toMatchObject({ action: "nudge", ready: [1] });
      expect(run({ flow: linked, lanes: { ses_lane: "running" } })).toMatchObject({ action: "nudge", ready: [2] });
      expect(run({ flow: linked, lanes: { ses_lane: "idle" } })).toMatchObject({
        action: "nudge",
        ready: [2],
        returned: [1],
      });
      expect(run({ flow: update(linked, { done: [2, 3] }), lanes: { ses_lane: "idle" } })).toMatchObject({
        action: "nudge",
        returned: [1],
      });
    }
    expect(action([user(), reply(DONE)], { flow: self, background: [{ ...shell, sessionID: "ses_other" }] })).toBe(
      "nudge",
    );
    expect(action([user(), reply(DONE)], { flow: self, background: [job] })).toBe("nudge");
    expect(action([user(), reply(ASK)], { ...wait, background: [{ ...job, agent: "verify/decide" }] })).toBe("skip");
  });

  test("old holds protect the ask without silencing independent work or a matched deadline", () => {
    const alarm = { ...user(), metadata: { automation: { name: waitName, id: "aut_1" } } };
    const deadline = { session: { metadata: { waitInput: { id: alarm.id }, lapsed: 1 } } };
    const manual = tool("terminal", { status: "completed", metadata: { choice: "manual" } });
    for (const hold of [answer("dismissed"), answer("answered", "Keep open"), manual]) {
      const prior = [user(), reply(ASK), hold];
      expect(action([...prior, reply(ASK)], { flow })).toBe("skip");
      const history = [...prior, idle()];
      expect(action([...history, note("mail"), reply(DONE)])).toBe("skip");
      expect(action([...history, note("mail"), reply(ASK)], { flow: update(linked, { done: [1, 2] }) })).toBe("skip");
      expect(action([...history, alarm, reply(DONE)])).toBe("skip");
      expect(action([...history, alarm, reply(DONE)], deadline)).toBe("nudge");
      expect(action([...history, alarm, reply(DONE), check(), reply(DONE)], deadline)).toBe("warn");
      const messages = [...history, note("subagent"), reply("The build returned.")];
      expect(review(turn(messages, { flow: update(linked, { done: [1] }) }))).toMatchObject({
        action: "nudge",
        ready: [2],
      });
      const result = review(turn(messages, { flow: update(linked, { done: [2] }), lanes: { ses_lane: "idle" } }));
      expect(result).toEqual({ action: "nudge", messageID: expect.any(String), returned: [1] });
    }
  });

  test("a linked result is not an unstarted launch, and a running replacement takes priority", () => {
    const extra = { flow: linked, lanes: { ses_lane: "idle" as const } };
    expect(review(turn([note("subagent"), reply(DONE)], extra))).toMatchObject({
      action: "nudge",
      ready: [2],
      returned: [1],
    });
    const replacement = link(linked, "ses_new", 1);
    const verdict = review(
      turn([user(), reply(DONE)], { ...extra, flow: replacement, background: [{ ...job, childSessionID: "ses_new" }] }),
    );
    expect(verdict).toEqual({ action: "nudge", ready: [2], messageID: expect.any(String) });
  });

  test("repair ignores the old dependent review while the build runs, not current or independent work", () => {
    const plan = start(
      undefined,
      `Release
1 build/general openai/model: Build
2 review/general openai/model: Review
3 gate: Verify
  repair: 1 max 2`,
    );
    const previous = link(link(plan, "ses_lane", 1), "ses_review", 2);
    const repaired = update(update(previous, { done: [1, 2], fail: [3] }), { repair: [1] });
    const lanes = { ses_lane: "idle", ses_review: "idle" } as const;
    const running = { flow: repaired, lanes, background: [job] };
    expect(ready(repaired)).toEqual([1]);
    expect(action([user(), reply("Waiting for the build.")], running)).toBe("skip");
    expect(review(turn([note("subagent"), reply(DONE)], { flow: repaired, lanes }))).toEqual({
      action: "nudge",
      messageID: expect.any(String),
      returned: [1],
    });
    const parallel = start(repaired, `${repaired.source}\n4 self: Check notes\n  after: none`);
    expect(review(turn([user(), reply(DONE)], { ...running, flow: parallel }))).toEqual({
      action: "nudge",
      messageID: expect.any(String),
      ready: [4],
    });
  });

  test("answers and user messages refresh the budget but automated prompts never do", () => {
    const checked = [user(), reply(ASK), check(), reply(DONE)];
    const automated = { ...user(), metadata: { automation: { name: "Colab result" } } };
    expect(action([...checked, automated, reply(DONE)])).toBe("warn");
    for (const message of [user(), answer("answered", "Go")])
      expect(action([...checked, message, reply(DONE)])).toBe("nudge");
    for (const message of [
      answer("dismissed"),
      answer("answered", "Keep open"),
      answer("answered", "Keep open (Recommended)"),
    ]) {
      expect(action([...checked, message, reply(ASK)])).toBe("skip");
      expect(action([...checked, message, idle(), automated, reply(DONE)])).toBe("skip");
      expect(action([...checked, message, user(), reply(DONE)])).toBe("nudge");
    }
  });

  test("a stale alarm alone cannot provoke a new check", () => {
    const alarm = { ...user(), metadata: { automation: { name: waitName, id: "aut_1" } } };
    const deadline = { session: { metadata: { waitInput: { id: alarm.id }, lapsed: 1 } } };
    for (const injected of [[], [instructions()]]) {
      const messages = [alarm, ...injected, reply(DONE)];
      expect(action([idle(), ...messages])).toBe("skip");
      expect(action([idle(), ...messages], { ...wait, flow })).toBe("skip");
      expect(action([idle(), note("shell"), ...messages])).toBe("nudge");
      expect(action([idle(), ...messages], deadline)).toBe("nudge");
      expect(action([idle(), ...messages], { ...deadline, standby: true })).toBe("nudge");
    }
  });

  test("standby never hides ready work or an actual decision, and a title grants nothing", () => {
    expect(action([user(), reply(DONE)], { session: { title: "[REVIEWME] WORK" } })).toBe("nudge");
    const owner = { standby: true, session: { title: "Domain Owner" } };
    expect(action([note("mail"), reply("Ready for future mail.")], owner)).toBe("skip");
    for (const text of [ASK, "Just your approval to ship.", "That requires separate approval."])
      expect(action([user(), reply(text)], owner)).toBe("nudge");
    expect(action([user(), reply(ASK)], { ...owner, background: [job] })).toBe("nudge");
    const extra = { ...owner, flow: linked, background: [job] };
    expect(review(turn([note("mail"), reply(DONE)], extra))).toMatchObject({ action: "nudge", ready: [2] });
    const released = { ...extra, flow: update(linked, { done: [2] }) };
    expect(review(turn([note("mail"), reply(DONE)], released))).toMatchObject({ action: "nudge", steps: [3] });
    expect(action([user(), reply(DONE)], { ...extra, ...wait })).toBe("nudge");
    expect(action([user(), reply(DONE)], { ...owner, ...wait })).toBe("skip");
    expect(action([user(), reply(ASK)], { ...owner, ...park({ kind: "blocked", on: "ses_peer" }) })).toBe("skip");
  });
});
