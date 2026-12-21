import { expect, test } from "bun:test";
import { Schema } from "effect";
import { harness, ISSUE, root, run, send, user } from "./harness.ts";
import { api } from "./rpc.ts";

const slot = { snapshot: "work", tab: 2 };

test("new names fit by display cells after trimming and overflow fails without writes", async () => {
  const h = harness();
  const sessionID = "ses_root";
  root(h, sessionID, { title: "Dash" });
  await run(h, async () => {
    const tool = h.tools.artifact;
    if (!tool) throw new Error("missing artifact tool");
    const decode = Schema.decodeUnknownSync(tool.input);
    const bind = (attach: string) => tool.execute(decode({ attach, links: [ISSUE] }), { sessionID });
    for (const name of ["界".repeat(17), "e\u0301".repeat(34)]) {
      await bind(` ${name} `);
      expect(h.kv.get(`bind/${sessionID}`)).toBe(name);
    }
    const before = [...h.kv];
    for (const bad of ["LeadPier #74 Payment Settings Scope", "界".repeat(17) + "x", "\u200B"]) {
      const result = await bind(bad).catch(String);
      expect(result).toContain("1 to 34 display cells");
    }
    for (const name of ["", "  ", "A/B", "A\nB", "A\u0085B", "A\u2028B"]) {
      expect(() => decode({ attach: name })).toThrow();
    }
    expect([...h.kv]).toEqual(before);
  });
});

test("long legacy names survive lookup, context, reslotting, relinking and reattachment", async () => {
  const name = "LeadPier #74 Payment Settings Scope";
  const sessionID = "ses_root";
  const links = [ISSUE.replace("88", "74"), "/repo"];
  const h = harness({ [`bind/${sessionID}`]: name, [`artifact/${name}`]: { links } });
  root(h);
  await run(h, async () => {
    const tool = h.tools.artifact;
    if (!tool) throw new Error("missing artifact tool");
    const call = (input: Record<string, unknown>) =>
      tool.execute(Schema.decodeUnknownSync(tool.input)(input), { sessionID });
    expect((await call({})).content).toContain(name);
    await call({ slot });
    expect(h.kv.get(`bind/${sessionID}`)).toEqual({ name, slot });
    const event = await send(h, [user("m0", "hello")]);
    expect(event.system[0].text).toContain(name);
    expect(event.system[0].text).toContain("Firefox tab 2");
    await call({ attach: name, links: [...links, "/more"] });
    expect(h.kv.get(`bind/${sessionID}`)).toEqual({ name, slot });
    await call({ slot: null });
    expect(h.kv.get(`bind/${sessionID}`)).toBe(name);
    await call({ detach: true });
    await call({ attach: name });
    expect(await h.rpc.bindings?.({ roots: [sessionID] })).toEqual({ [sessionID]: name });
    expect(h.kv.get(`artifact/${name}`)).toEqual({ links: [...links, "/more"] });
  });
});

test("bindings skips unbound roots, malformed bindings, corrupt names, and missing or invalid records", async () => {
  const full = "🌿".repeat(40);
  const h = harness({
    "bind/ses_missing": "Missing",
    "bind/ses_invalid": "Invalid",
    "bind/ses_slot": { name: "Good", slot: { ...slot, tab: 9 } },
    "bind/ses_bad": { name: 42 },
    "bind/ses_good": "Good",
    "bind/ses_slotted": { name: "Dash", slot },
    "bind/ses_unicode": full,
    "bind/ses_corrupt": "A/B",
    "artifact/Invalid": { links: ["relative"] },
    "artifact/Good": { links: [ISSUE] },
    "artifact/Dash": { links: [ISSUE] },
    [`artifact/${full}`]: { links: [ISSUE] },
    "artifact/A/B": { links: [ISSUE] },
  });
  const roots = [
    "ses_none",
    "ses_missing",
    "ses_invalid",
    "ses_slot",
    "ses_bad",
    "ses_good",
    "ses_slotted",
    "ses_unicode",
    "ses_corrupt",
  ];
  await run(h, async () => {
    expect(await h.rpc.bindings?.({ roots })).toEqual({ ses_good: "Good", ses_slotted: "Dash", ses_unicode: full });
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
