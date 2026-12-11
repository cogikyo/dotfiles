import { expect, setSystemTime, test } from "bun:test";
import { added, call, ended, harness, ISSUE, reply, root, run, send, SILENT, user } from "./harness.ts";

test("turn-1 prompt anchors an initial note on messages[0] and replays it byte-identically", async () => {
  const h = harness({
    "artifact/#88 Partner Status": { links: [ISSUE] },
    "artifact/LeadPier #88": { links: [ISSUE] },
  });
  root(h);
  await run(h, async () => {
    const first = await send(h, [user("m0", `Fix ${ISSUE}.`)]);
    const [initial] = added(first.messages[0]);
    expect(initial).toContain("Artifact check: this session started concrete work");
    expect(initial).toContain('Matching artifacts: "LeadPier #88"; reuse one by name.');
    expect(initial).not.toContain("Partner Status");
    expect(initial).toContain(SILENT);

    const step = await send(h, [user("m0", `Fix ${ISSUE}.`), reply("a0")]);
    expect(added(step.messages[0])).toEqual([initial]);
    await ended(h);
    const next = await send(h, [user("m0", `Fix ${ISSUE}.`), reply("a0"), user("m1", "thanks")]);
    expect(added(next.messages[0])).toEqual([initial]);
    expect(added(next.messages[2])).toEqual([]);
  });
});

test("turn-end initial arms on concrete work and anchors only on the next user message", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    expect(added((await send(h, [user("m0", "hello")])).messages[0])).toEqual([]);
    await call(h, "read", { path: "/repo/src/a.ts" });
    const steer = await send(h, [user("m0", "hello"), reply("a0")]);
    expect(added(steer.messages[0])).toEqual([]);
    await ended(h);
    const head = await send(h, [user("m0", "hello")]);
    expect(added(head.messages[0])).toEqual([]);
    const next = await send(h, [user("m0", "hello"), reply("a0"), user("m1", "go on")]);
    expect(added(next.messages[0])).toEqual([]);
    expect(added(next.messages[2])[0]).toContain("`/repo/src/a.ts`");
    await ended(h);
    await call(h, "read", { path: "/repo/src/b.ts" });
    await ended(h);
    const later = await send(h, [user("m0", "hello"), reply("a0"), user("m1", "go on"), user("m2", "more")]);
    expect(added(later.messages[3])).toEqual([]);
    expect(added(later.messages[2])).toHaveLength(1);
  });
});

test("an arm left undelivered by a turn without a user message expires at that turn's end", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "hello")]);
    await call(h, "read", { path: "/repo/src/a.ts" });
    await ended(h);
    await send(h, [user("m0", "hello"), reply("a0")]);
    await ended(h);
    const next = await send(h, [user("m0", "hello"), reply("a0"), user("m1", "go on")]);
    expect(added(next.messages[2])).toEqual([]);
  });
});

test("workflow start and end append notes to the tool result unless artifact ran this turn", async () => {
  const h = harness({ "artifact/Dash": { links: ["https://dash.cogikyo.com"] } });
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "check https://dash.cogikyo.com/x")]);
    const started = await call(h, "workflow", { start: true }, { content: "Started rev 1." });
    expect(started).toStartWith("Started rev 1.\n\nArtifact check (workflow started): if this workflow");
    expect(started).toContain('Matching artifacts: "Dash"');
    const array = await call(h, "workflow", { end: true }, { content: [{ type: "text", text: "Ended" }] });
    expect(array).toMatchObject([{ type: "text", text: "Ended" }, { type: "text" }]);
    expect(JSON.stringify(array)).toContain("Artifact check (workflow ended)");
    expect(await call(h, "workflow", { done: [1] }, { content: "Done." })).toBe("Done.");

    await h.tools.artifact?.execute({ attach: "Dash" }, { sessionID: "ses_root" });
    expect(await call(h, "workflow", { start: true }, { content: "Started rev 2." })).toBe("Started rev 2.");
    await ended(h);
    const attached = await call(h, "workflow", { start: true }, { content: "Started rev 3." });
    expect(attached).toContain('Artifact check (workflow started): this session is attached to "Dash"');
    expect(await call(h, "workflow", { end: true }, { content: "Ended." })).toBe("Ended.");
  });
});

const tool = (id: string, name: string, input: unknown, { text = "ok", executed = true } = {}) => ({
  type: "tool",
  id,
  name,
  executed,
  state: { status: "completed", input, content: [{ type: "text", text }] },
});

test("agy provider-executed tools feed file work and command output once", async () => {
  const h = harness();
  root(h);
  const pull = "https://git.linecode.dev/LeadPier/statistics/pulls/45";
  const called = (id: string, executed = true) =>
    h.events.push({ type: "session.tool.called", data: { sessionID: "ses_root", id, executed, input: {} } });
  await run(h, async () => {
    await send(h, [user("m0", "hi")]);
    h.contexts.set("ses_root", [
      { type: "user" },
      {
        type: "assistant",
        content: [
          tool("c1", "write_file", { Path: "/repo/a.ts", Content: "x" }),
          tool("c2", "run_command", { CommandLine: "tea pr create" }, { text: `Created ${pull}`, executed: false }),
        ],
      },
    ]);
    await called("c1");
    await called("c2", false);
    await ended(h);
    const next = await send(h, [user("m0", "hi"), reply("a0"), user("m1", "go")]);
    const [initial] = added(next.messages[2]);
    expect(initial).toContain("`/repo/a.ts`");
    expect(initial).not.toContain(pull);

    h.contexts.set("ses_root", [
      { type: "user" },
      {
        type: "assistant",
        content: [tool("c3", "run_command", { CommandLine: "tea pr create" }, { text: `Created ${pull}` })],
      },
    ]);
    await called("c3");
    await ended(h);
    const later = await send(h, [user("m0", "hi"), reply("a0"), user("m1", "go"), user("m2", "more")]);
    expect(added(later.messages[3])[0]).toContain(`a concrete target emerged (\`${pull}\`)`);
  });
});

test("emerged arms on a new PR URL after the initial note; shift arms when attached work moves", async () => {
  const h = harness({ "artifact/Dash": { links: ["https://dash.cogikyo.com"] } });
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "fix ~/apps/dash/a.ts")]);
    await ended(h);
    await call(h, "shell", { command: "tea pr create" }, { content: `Created ${ISSUE.replace("issues", "pulls")}` });
    await ended(h);
    const emerged = await send(h, [user("m0", "x"), reply("a0"), user("m1", "next")]);
    expect(added(emerged.messages[2])[0]).toContain("Artifact check: a concrete target emerged");

    await h.tools.artifact?.execute({ attach: "Dash" }, { sessionID: "ses_root" });
    await ended(h);
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    try {
      await send(h, [user("m0", "x"), reply("a0"), user("m2", "now look at https://api.cullyn.dev/v1")]);
      await ended(h);
      const shift = await send(h, [user("m0", "x"), reply("a0"), user("m3", "go")]);
      expect(added(shift.messages[2])[0]).toContain('attached to "Dash", but work moved to new targets');
      expect(added(shift.messages[2])[0]).toContain("`https://api.cullyn.dev/v1`");
    } finally {
      setSystemTime();
    }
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
      ["ses_closed", "ses_refusals", "ses_archived", "ses_child"].map(async (id) => [
        added((await send(h, [user("m0", `Fix ${ISSUE}`)], id)).messages[0]),
        await call(h, "workflow", { start: true }, { content: "Started.", sessionID: id }),
      ]),
    );
    expect(quiet).toEqual(Array.from({ length: 4 }, () => [[], "Started."]));
  });
});

test("manual detach and attach record targets; moved sessions stop arming here; deleted sessions lose state", async () => {
  const h = harness({ "artifact/LeadPier #88": { links: [ISSUE] }, "nudge/ses_gone": { epoch: "" } });
  root(h);
  await run(h, async () => {
    await Bun.sleep(15);
    expect(h.kv.has("nudge/ses_gone")).toBe(false);
    await h.tools.artifact?.execute({ attach: "LeadPier #88" }, { sessionID: "ses_root" });
    expect(h.kv.get("nudge/ses_root")).toMatchObject({ seenTargets: ["leadpier#88"] });
    await h.tools.artifact?.execute({ detach: true }, { sessionID: "ses_root" });
    expect(h.kv.get("nudge/ses_root")).toMatchObject({ manualDetached: ["leadpier#88"] });
    await ended(h);

    await send(h, [user("m0", "hi")]);
    await call(h, "read", { path: "/repo/a.ts" });
    await ended(h);
    const routine = await send(h, [user("m0", "hi"), reply("a0"), user("m1", "x")]);
    expect(added(routine.messages[2])).toEqual([]);

    root(h, "ses_move");
    const history = [user("m0", "hi"), reply("a0"), user("m1", "regroup")];
    await send(h, history, "ses_move");
    await call(h, "skill", { id: "regroup" }, { sessionID: "ses_move" });
    await h.events.push({ type: "session.moved", data: { sessionID: "ses_move" } });
    await ended(h, "ses_move");
    const moved = await send(h, [...history, user("m2", "x")], "ses_move");
    expect(added(moved.messages[3])).toEqual([]);
    await ended(h, "ses_move");
    const kept = await send(h, [...history, user("m2", "x"), user("m3", "y")], "ses_move");
    expect(added(kept.messages[4])[0]).toContain("Artifact check (after regroup)");

    await h.events.push({ type: "session.deleted", data: { sessionID: "ses_root" } });
    expect(h.kv.has("nudge/ses_root")).toBe(false);
  });
});
