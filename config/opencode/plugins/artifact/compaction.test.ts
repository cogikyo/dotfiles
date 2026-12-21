import { expect, test } from "bun:test";
import { added, harness, ISSUE, root, run, send, user } from "./harness.ts";

const checkpoint = user("cmp_1", `LeadPier #88: ${ISSUE} ~/dotfiles/a.ts`);
const wake = user("m1", "Compaction finished");

test("a checkpoint cannot act as the opening prompt or arm a reminder for the wake message", async () => {
  const h = harness();
  root(h);
  h.contexts.set("ses_root", [{ type: "compaction", id: checkpoint.id }]);
  await run(h, async () => {
    expect((await send(h, [checkpoint])).messages.flatMap(added)).toEqual([]);
    expect((await send(h, [checkpoint, wake])).messages.flatMap(added)).toEqual([]);
    expect(h.kv.has("nudge/ses_root")).toBe(false);
  });
});

test("a bound session keeps only its fixed context line after compaction", async () => {
  const h = harness({ "artifact/Dash": { links: ["https://dash.cogikyo.com"] } });
  root(h);
  await run(h, async () => {
    await h.tools.artifact?.execute({ attach: "Dash" }, { sessionID: "ses_root" });
    const before = await send(h, [user("m0", "hi")]);
    h.contexts.set("ses_root", [{ type: "compaction", id: checkpoint.id }]);
    const after = await send(h, [checkpoint, wake]);
    expect(after.messages.flatMap(added)).toEqual([]);
    expect(after.system[0].text).toContain('attached to the artifact "Dash"');
    expect(after.system).toEqual(before.system);
  });
});

test("compaction does not move the original reminder to a new message", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    const first = await send(h, [user("m0", "LeadPier #88: fix status")]);
    expect(added(first.messages[0])).toHaveLength(1);
    h.contexts.set("ses_root", [{ type: "compaction", id: checkpoint.id }]);
    expect((await send(h, [checkpoint])).messages.flatMap(added)).toEqual([]);
    expect((await send(h, [checkpoint, wake])).messages.flatMap(added)).toEqual([]);
  });
});

test("a manual detach while unbound survives compaction, reload and new mentions", async () => {
  const h = harness();
  root(h);
  await run(h, async () => {
    await h.tools.artifact?.execute({ detach: true }, { sessionID: "ses_root" });
    h.contexts.set("ses_root", [{ type: "compaction", id: checkpoint.id }]);
    expect((await send(h, [checkpoint, wake])).messages.flatMap(added)).toEqual([]);
  });
  const restarted = harness(Object.fromEntries(h.kv));
  root(restarted);
  await run(restarted, async () => {
    const head = user("m1", "LeadPier #88: fix status");
    expect(added((await send(restarted, [head])).messages[0])).toEqual([]);
  });
});

test("legacy notes, regroup flags and detach records do not revive old suggestions", async () => {
  const legacy = {
    epoch: "",
    notes: [{ kind: "initial", anchorID: "m0", text: "attach LeadPier #74" }],
    pendingRegroup: true,
    manualDetached: ["leadpier#88"],
    seenTargets: [],
    wrote: true,
    lastNudgeAt: 0,
    initialSent: true,
  };
  const h = harness({ "nudge/ses_root": legacy });
  root(h);
  await run(h, async () => {
    const head = user("m0", "LeadPier #88: fix status");
    expect(added((await send(h, [head])).messages[0])).toEqual([]);
    h.contexts.set("ses_root", [{ type: "compaction", id: checkpoint.id }]);
    expect((await send(h, [checkpoint, wake])).messages.flatMap(added)).toEqual([]);
    expect(h.kv.get("nudge/ses_root")).toBe(legacy);
  });
});
