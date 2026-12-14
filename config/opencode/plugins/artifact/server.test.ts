import { expect, test } from "bun:test";
import { propose } from "../sessions/roles.ts";
import { added, harness, ISSUE, reply, root, run, send, SILENT, user } from "./harness.ts";

test("a dedicated PR gets one repo-scoped reminder without unrelated stored names", async () => {
  const pull = "https://git.linecode.dev/LeadPier/statistics/pulls/88";
  const h = harness({ "artifact/LeadPier #88": { links: [ISSUE, pull] } });
  root(h, "ses_root", { title: "STATISTICS" });
  await run(h, async () => {
    const event = await send(h, [user("m0", `${pull}: finish the review`)]);
    const [note] = added(event.messages[0]);
    expect(note).toContain(pull);
    expect(note).not.toContain("LeadPier #88");
    expect(h.tools.artifact?.description).toContain("only when this session itself owns one lasting");
    expect(h.tools.artifact?.description).toContain("34 display cells");
    expect(h.tools.artifact?.description).toContain("aggregate view");
  });
});

test("PMs and LEADPIER ISSUES stay quiet but can explicitly attach an aggregate and keep its slot", async () => {
  const h = harness();
  root(h, "ses_pm", { title: "LEADPIER PM" });
  root(h, "ses_coord", {
    title: "Delivery",
    metadata: { sessionRole: propose("ses_coord", "coordinator", "Delivery") },
  });
  root(h, "ses_issues", { title: "LEADPIER ISSUES" });
  const head = user("m0", "LeadPier #88: fix status");
  const attach = "LeadPier Kanban";
  const links = [
    "https://git.linecode.dev/LeadPier/-/projects/5",
    "https://git.linecode.dev/LeadPier/management/issues",
  ];
  const slot = { snapshot: "leadpier", tab: 2 };
  await run(h, async () => {
    await Promise.all(
      Array.from(h.sessions.keys(), async (sessionID) => {
        expect(added((await send(h, [head], sessionID)).messages[0])).toEqual([]);
        await h.tools.artifact?.execute({ attach, links, slot }, { sessionID });
        const history = [head, reply("a0"), user("m1", "LeadPier #74: inspect this")];
        const event = await send(h, history, sessionID);
        expect(event.messages.flatMap(added)).toEqual([]);
        expect(event.system[0].text).toContain(attach);
        expect(event.system[0].text).toContain(links[0]);
        expect(event.system[0].text).toContain("Firefox tab 2");
        expect(h.kv.get(`bind/${sessionID}`)).toEqual({ name: attach, slot });
      }),
    );
  });
});

test("role and title changes suppress even a previously anchored reminder", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    const head = user("m0", "LeadPier #88: fix status");
    expect(added((await send(h, [head])).messages[0])).toHaveLength(1);
    root(h, "ses_root", { title: "LEADPIER PM" });
    expect(added((await send(h, [head, reply("a0")])).messages[0])).toEqual([]);
    root(h, "ses_root", { metadata: { sessionRole: propose("ses_root", "coordinator", "Delivery") } });
    expect(added((await send(h, [head, reply("a0")])).messages[0])).toEqual([]);
  });
});

const task = "LeadPier #88: fix status";
test.each([
  { type: "synthetic", id: "m0", text: task },
  { type: "skill", id: "m0", text: task },
  { type: "shell", id: "m0", text: task },
  { type: "user", id: "m0", text: "hello" },
  { type: "user", id: "other", text: task },
])("only original user text counts, not %j", async (original) => {
  const h = harness();
  root(h);
  await run(h, async () => {
    h.contexts.set("ses_root", [original]);
    expect(added((await send(h, [user("m0", task)])).messages[0])).toEqual([]);
  });
});

test("turn-1 prompt anchors an initial note on messages[0] and replays it byte-identically", async () => {
  const h = harness({
    "artifact/#88 Partner Status": { links: [ISSUE] },
    "artifact/LeadPier #74": { links: [ISSUE.replace("88", "74"), ISSUE] },
    "artifact/LeadPier #88": { links: [ISSUE] },
  });
  root(h, "ses_root", { title: "[FIX] #88 Status" });
  await run(h, async () => {
    const head = user("m0", `Fix #88 in ${ISSUE}.`);
    const first = await send(h, [head]);
    const [initial] = added(first.messages[0]);
    expect(initial).toContain("Artifact check:");
    expect(initial).toContain("`LeadPier #88`");
    expect(initial).not.toContain("#74");
    expect(initial).not.toContain("Partner Status");
    expect(initial).toContain(SILENT);

    const step = await send(h, [head, reply("a0")]);
    expect(added(step.messages[0])).toEqual([initial]);
    const next = await send(h, [head, reply("a0"), user("m1", "see LeadPier #74")]);
    expect(added(next.messages[0])).toEqual([initial]);
    expect(added(next.messages[2])).toEqual([]);
  });
});

const tool = (name: string, input: unknown, content = "ok") => ({
  type: "tool",
  name,
  state: { status: "completed", input, content },
});

test("reads, writes, delegation, shell results, workflows and regroup do not trigger reminders", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    expect(h.hooks.tools).toEqual([]);
    expect(h.hooks.events).toEqual(["session.deleted"]);
    const head = user("m0", "hello");
    expect(added((await send(h, [head])).messages[0])).toEqual([]);
    const content = [
      tool("read", { path: "/repo/src/a.ts" }),
      tool("write_file", { Path: "/repo/src/a.ts" }),
      tool("subagent", { prompt: task }, ISSUE),
      tool("shell", { command: `echo ${ISSUE}` }, ISSUE),
      tool("run_command", { CommandLine: "tea pr create" }, ISSUE.replace("issues", "pulls")),
      tool("workflow", { start: true }, "Started rev 1."),
      tool("skill", { id: "regroup" }),
      tool("workflow", { end: true }, "Ended."),
    ];
    const history = [head, { id: "a0", role: "assistant", content }, user("m1", task)];
    const before = structuredClone(history);
    expect((await send(h, history)).messages).toEqual(before);
    expect(h.kv.has("nudge/ses_root")).toBe(false);
  });
});

test("a canonical name whose main link points elsewhere cannot suggest a ticket", async () => {
  const h = harness({ "artifact/LeadPier #88": { links: [ISSUE.replace("88", "74"), ISSUE] } });
  root(h);
  await run(h, async () => {
    const head = user("m0", "LeadPier #88: fix status");
    expect(added((await send(h, [head])).messages[0])).toEqual([]);
    const next = await send(h, [head, reply("a0"), user("m1", "LeadPier #74: look here")]);
    expect(added(next.messages[2])).toEqual([]);
    expect(added(next.messages[0])).toEqual([]);
  });
});

test("new links and ticket mentions do not shift an existing binding", async () => {
  const h = harness({ "artifact/Dash": { links: ["https://dash.cogikyo.com"] } });
  root(h);
  await run(h, async () => {
    await h.tools.artifact?.execute({ attach: "Dash" }, { sessionID: "ses_root" });
    const shift = await send(h, [user("m0", task), reply("a0"), user("m1", "see https://api.cullyn.dev/v1")]);
    expect(shift.messages.flatMap(added)).toEqual([]);
    expect(shift.system[0].text).toContain('attached to the artifact "Dash"');
    expect(shift.system[0].text).not.toContain("LeadPier");
  });
});

test("multi-URL sweeps, exempt sessions, and child sessions get no nudges", async () => {
  const h = harness();
  root(h);
  root(h, "ses_closed", { title: "[CLOSED] done" });
  root(h, "ses_refusals", { title: "[REFUSALS] x" });
  root(h, "ses_archived", { time: { created: 0, archived: 1 } });
  root(h, "ses_child", { parentID: "ses_root" });
  await run(h, async () => {
    const sweep = await send(h, [user("m0", "board: LeadPier #1, LeadPier #2, LeadPier #3")]);
    expect(added(sweep.messages[0])).toEqual([]);
    const quiet = await Promise.all(
      ["ses_closed", "ses_refusals", "ses_archived", "ses_child"].map(async (id) =>
        added((await send(h, [user("m0", task)], id)).messages[0]),
      ),
    );
    expect(quiet).toEqual([[], [], [], []]);
  });
});

test("manual detach suppresses replay and later suggestions", async () => {
  const h = harness({ "artifact/LeadPier #88": { links: [ISSUE] } });
  root(h);
  await run(h, async () => {
    const head = user("m0", "LeadPier #88: fix status");
    expect(added((await send(h, [head])).messages[0])).toHaveLength(1);
    await h.tools.artifact?.execute({ attach: "LeadPier #88" }, { sessionID: "ses_root" });
    expect(added((await send(h, [head])).messages[0])).toEqual([]);
    await h.tools.artifact?.execute({ detach: true }, { sessionID: "ses_root" });
    expect(h.kv.get("nudge/ses_root")).toEqual({ detached: true });
    expect(added((await send(h, [head])).messages[0])).toEqual([]);
    const next = await send(h, [head, reply("a0"), user("m1", "LeadPier #74: next")]);
    expect(next.messages.flatMap(added)).toEqual([]);
  });
});

test("reconciliation and session deletion clear only the corresponding reminder records", async () => {
  const marker = { detached: true };
  const h = harness({ "nudge/ses_gone": marker, "nudge/ses_deleted": marker, "nudge/ses_root": marker });
  root(h);
  root(h, "ses_deleted");
  h.deleted.push("ses_deleted");
  await run(h, async () => {
    await Bun.sleep(0);
    expect([...h.kv]).toEqual([["nudge/ses_root", marker]]);
  });
});
