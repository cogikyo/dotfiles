import { expect, spyOn, test } from "bun:test";
import { harness, ISSUE, root, run } from "./harness.ts";
import { api } from "./rpc.ts";

const slot = { snapshot: "work", tab: 2 };

test("bindings reads only requested keys and returns just the exact names for legacy and slotted bindings", async () => {
  const name = "Cafe\u0301 #88";
  const h = harness({
    "bind/ses_legacy": name,
    "bind/ses_slot": { name: "Dash", slot },
    "bind/ses_other": "Dash",
    [`artifact/${name}`]: { links: ["/repo/src"] },
    "artifact/Dash": { links: [ISSUE] },
  });
  await run(h, async () => {
    const get = spyOn(h.ctx.storage, "get");
    const scan = spyOn(h.ctx.storage, "scan");
    const set = spyOn(h.ctx.storage, "set");
    const remove = spyOn(h.ctx.storage, "remove");
    const session = spyOn(h.ctx.session, "get");
    const result = await h.rpc.bindings?.({ roots: ["ses_legacy", "ses_slot", "ses_legacy"] });
    const expected = { ses_legacy: name, ses_slot: "Dash" };
    expect(result).toEqual(expected);
    expect(await api.methods.bindings.output["~standard"].validate(result)).toEqual({ value: expected });
    expect(get.mock.calls.flat().toSorted()).toEqual([
      `artifact/${name}`,
      "artifact/Dash",
      "bind/ses_legacy",
      "bind/ses_slot",
    ]);
    expect(scan).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
    expect(h.emitted).toEqual([]);
  });
});

test("bindings skips unbound roots, malformed bindings and missing or invalid records", async () => {
  const h = harness({
    "bind/ses_missing": "Missing",
    "bind/ses_invalid": "Invalid",
    "bind/ses_slot": { name: "Good", slot: { ...slot, tab: 9 } },
    "bind/ses_bad": { name: 42 },
    "bind/ses_good": "Good",
    "artifact/Invalid": { links: ["relative"] },
    "artifact/Good": { links: [ISSUE] },
  });
  const roots = ["ses_none", "ses_missing", "ses_invalid", "ses_slot", "ses_bad", "ses_good"];
  await run(h, async () => {
    expect(await h.rpc.bindings?.({ roots })).toEqual({ ses_good: "Good" });
  });
});

test("bindings rejects corrupt stored names without trimming and counts Unicode code points", async () => {
  const h = harness();
  const full = "🌿".repeat(40);
  const names = ["X", full, "", " X", "X\u00a0", "A/B", "A\nB", "A\u0085B", `${full}X`];
  const roots = names.map((name, i) => {
    const id = `ses_${i}`;
    h.kv.set(`bind/${id}`, i % 2 ? { name, slot } : name);
    h.kv.set(`artifact/${name}`, { links: [ISSUE] });
    return id;
  });
  await run(h, async () => {
    expect(await h.rpc.bindings?.({ roots })).toEqual({ ses_0: "X", ses_1: full });
  });
});

test("bindings reflects detach and rebind without stale names", async () => {
  const h = harness({ "bind/ses_root": "Old", "artifact/Old": { links: [ISSUE] } });
  root(h);
  const lookup = () => h.rpc.bindings?.({ roots: ["ses_root"] });
  await run(h, async () => {
    expect(await lookup()).toEqual({ ses_root: "Old" });
    await h.tools.artifact?.execute({ detach: true }, { sessionID: "ses_root" });
    expect(await lookup()).toEqual({});
    await h.tools.artifact?.execute({ attach: "New", links: [ISSUE], slot }, { sessionID: "ses_root" });
    expect(await lookup()).toEqual({ ses_root: "New" });
    await h.tools.artifact?.execute({ attach: "Old" }, { sessionID: "ses_root" });
    expect(await lookup()).toEqual({ ses_root: "Old" });
  });
});

test("bindings accepts zero through 200 root IDs and rejects 201 at the RPC boundary", async () => {
  const { validate } = api.methods.bindings.input["~standard"];
  const roots = Array.from({ length: 200 }, (_, i) => `ses_${i}`);
  expect(await validate({ roots: [] })).not.toHaveProperty("issues");
  expect(await validate({ roots })).not.toHaveProperty("issues");
  expect(await validate({ roots: [...roots, "ses_200"] })).toHaveProperty("issues");
  const h = harness({ "bind/ses_199": "Last", "artifact/Last": { links: [ISSUE] } });
  await run(h, async () => {
    expect(await h.rpc.bindings?.({ roots: [] })).toEqual({});
    expect(await h.rpc.bindings?.({ roots })).toEqual({ ses_199: "Last" });
  });
});
