import { expect, test } from "bun:test";
import { added, call, compaction, drain, ended, harness, ISSUE, reply, root, run, send, user } from "./harness.ts";

test("/regroup with same-drain compaction lands on the wake message, not the checkpoint", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "hi")]);
    await call(h, "skill", { id: "regroup" });
    await call(h, "compact", { requested: true });
    expect(h.kv.get("nudge/ses_root")).toMatchObject({ pendingRegroup: true });
    await drain(h, "cmp_1");
    const checkpoint = await send(h, [user("c0", "<checkpoint>")]);
    expect(added(checkpoint.messages[0])).toEqual([]);
    const wake = await send(h, [user("c0", "<checkpoint>"), user("c1", "Compaction finished")]);
    expect(added(wake.messages[0])).toEqual([]);
    expect(added(wake.messages[1])[0]).toContain("Artifact check (after regroup)");
    expect(h.kv.get("nudge/ses_root")).toMatchObject({ epoch: "cmp_1", pendingRegroup: false });
  });
});

test("an artifact call in the /regroup turn suppresses the post-compaction note", async () => {
  const h = harness({ "artifact/Dash": { links: ["https://dash.cogikyo.com"] } });
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "hi")]);
    await call(h, "skill", { id: "regroup" });
    await h.tools.artifact?.execute({ attach: "Dash" }, { sessionID: "ses_root" });
    await call(h, "compact", { requested: true });
    await drain(h, "cmp_1");
    const wake = await send(h, [user("c0", "<checkpoint>"), user("c1", "Compaction finished")]);
    expect(added(wake.messages[1])).toEqual([]);
  });
});

test("a same-drain compaction drops pre-compaction turn state instead of settling it", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "hi")]);
    await call(h, "read", { path: "/repo/a.ts" });
    await drain(h, "cmp_1");
    const wake = await send(h, [user("c0", "<checkpoint>"), user("c1", "Compaction finished")]);
    expect(added(wake.messages[1])).toEqual([]);
  });
});

test("a late compaction.ended never re-anchors a note already sent under the new epoch", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "hi")]);
    await call(h, "read", { path: "/repo/a.ts" });
    await ended(h);
    h.contexts.set("ses_root", [{ type: "compaction", id: "cmp_1" }]);
    const wake = await send(h, [user("c0", "<checkpoint>"), user("c1", "go")]);
    const [note] = added(wake.messages[1]);
    expect(note).toContain("`/repo/a.ts`");
    await compaction(h, "ended");
    const step = await send(h, [user("c0", "<checkpoint>"), user("c1", "go"), reply("a1")]);
    expect(added(step.messages[1])).toEqual([note]);
  });
});

test("a head-only checkpoint neither takes a note nor feeds its body into turn targets", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    await send(h, [user("m0", "hi")]);
    h.contexts.set("ses_root", [{ type: "compaction", id: "cmp_1" }]);
    await compaction(h, "ended");
    const checkpoint = await send(h, [user("c0", `<checkpoint> ${ISSUE} ~/dotfiles/a.ts`)]);
    expect(added(checkpoint.messages[0])).toEqual([]);
    await send(h, [user("c0", "<checkpoint>"), user("c1", "go")]);
    await ended(h);
    const next = await send(h, [user("c0", "<checkpoint>"), user("c1", "go"), user("c2", "more")]);
    expect(added(next.messages[2])).toEqual([]);
  });
});

test("/regroup without compaction arms at turn end, and a cancelled or failed compaction does not block it", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    const history = [user("m0", "hi"), reply("a0"), user("m1", "regroup")];
    await send(h, history);
    await call(h, "skill", { id: "regroup" });
    const queue = { sessionID: "ses_root", inboxID: "inb_1" };
    await h.events.push({ type: "session.inbox.enqueued", data: { ...queue, item: { type: "compaction" } } });
    await h.events.push({ type: "session.inbox.cancelled", data: queue });
    await ended(h);
    const next = await send(h, [...history, user("m2", "ok")]);
    expect(added(next.messages[3])[0]).toContain("Artifact check (after regroup)");

    await call(h, "skill", { id: "regroup" });
    await call(h, "compact", {});
    await compaction(h, "started");
    await compaction(h, "failed");
    await ended(h);
    const after = await send(h, [...history, user("m2", "ok"), user("m3", "again")]);
    expect(added(after.messages[4])[0]).toContain("Artifact check (after regroup)");
  });
});

test("a workflow start in the /regroup turn replaces the regroup note, and an empty end adds nothing", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    const history = [user("m0", "hi"), reply("a0"), user("m1", "regroup")];
    await send(h, history);
    await call(h, "skill", { id: "regroup" });
    expect(await call(h, "workflow", { start: true }, { content: "Started rev 1." })).toContain("workflow started");
    expect(await call(h, "workflow", { end: true }, { content: "No workflow is stored." })).toBe(
      "No workflow is stored.",
    );
    await ended(h);
    const next = await send(h, [...history, user("m2", "ok")]);
    expect(added(next.messages[3])).toEqual([]);
  });
});
