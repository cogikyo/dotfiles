import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import {
  applyNotes,
  COOLDOWN,
  decode,
  deliver,
  exempt,
  flowed,
  opening,
  phrase,
  settle,
  touch,
  type Anchor,
  type HookMessage,
  type State,
} from "./nudge.ts";
import { absorb, extract, file, linked, match, observe, regrouped, turn, type Target } from "./targets.ts";

const BASE = "/repo";
const ISSUE = "https://git.linecode.dev/LeadPier/management/issues/88";
const keys = (found: readonly Target[]) => found.map((target) => target.key);
const state = (patch: Partial<State> = {}): State => ({ ...decode(undefined, ""), ...patch });
const user = (id: string, text: string): HookMessage => ({ id, role: "user", content: [{ type: "text", text }] });
const note = (kind: Anchor["kind"], anchorID: string): Anchor => ({ kind, anchorID, text: `${kind} note` });
const texts = (message?: HookMessage) =>
  (message?.content ?? []).map((part) =>
    typeof part === "object" && part !== null && "text" in part ? String(part.text) : "",
  );

describe("extract", () => {
  test("normalizes LeadPier Gitea URLs and shorthand refs to one ticket key", () => {
    const found = extract(`See ${ISSUE}#issuecomment-4, then https://git.linecode.dev/LeadPier/Web/pulls/90).`, BASE);
    expect(keys(found)).toEqual(["leadpier#88", "git.linecode.dev/leadpier/web/pulls/90"]);
    expect(found[0]?.label).toBe(ISSUE);
    expect(keys(extract("LeadPier #12, LeadPier/management#13 and management#14", BASE))).toEqual([
      "leadpier#12",
      "leadpier#13",
      "leadpier#14",
    ]);
  });

  test("keys other LeadPier repos by full URL and ignores their shorthand", () => {
    expect(keys(extract("fix web#5 and management#6", BASE))).toEqual(["leadpier#6"]);
    expect(keys(extract("LeadPier: step#2, worker#1, LeadPier/statistics#45", BASE))).toEqual([]);
    const pull = extract("https://git.linecode.dev/LeadPier/statistics/pulls/45", BASE);
    expect(keys([...pull, ...extract("https://git.linecode.dev/LeadPier/management/issues/45", BASE)])).toEqual([
      "git.linecode.dev/leadpier/statistics/pulls/45",
      "leadpier#45",
    ]);
    expect(phrase({ kind: "emerged", targets: pull, matches: [] })).not.toContain("LeadPier #45");
  });

  test("keys live sites by host and GitHub tickets by URL, dropping boilerplate", () => {
    const found = extract(
      [
        "https://dash.cogikyo.com/settings?tab=1 http://localhost:3000/a/ https://github.com/o/r/pull/7",
        "https://opencode.ai/config.json https://www.w3.org/2000/svg https://schemas.example.dev/x https://example.com",
      ].join(" "),
      BASE,
    );
    expect(found.map(({ key, kind }) => `${kind}:${key}`)).toEqual([
      "site:dash.cogikyo.com",
      "ticket:github.com/o/r/pull/7",
    ]);
    expect(keys(extract("http://127.0.0.1:41234/x", BASE, true))).toEqual(["127.0.0.1:41234"]);
    expect(keys(linked(["http://localhost:3000"]))).toEqual(["localhost:3000"]);
  });

  test("keeps general URLs and paths only from loose sources", () => {
    const said = "Read https://docs.rs/x and ~/dotfiles/a.ts, /home/me/apps/dash/, /tmp/opencode/output/x, /regroup";
    expect(keys(extract(said, BASE))).toEqual([]);
    expect(keys(extract(said, BASE, true))).toEqual(["docs.rs/x", `${homedir()}/dotfiles/a.ts`, "/home/me/apps/dash"]);
    expect(keys(extract("/home/me/x/node_modules/y/z.js", BASE, true))).toEqual([]);
    expect(file("/", BASE)?.key).toBe("/");
  });
});

describe("turn", () => {
  test("a source with three distinct URLs is a sweep and keeps only its files", () => {
    const into = turn();
    absorb(into, extract("LeadPier #1, LeadPier #1 and https://a.cogikyo.com ~/x/y", BASE, true));
    expect(into.sweep).toBe(false);
    const board = turn();
    absorb(board, extract("LeadPier #1, LeadPier #2, LeadPier #3, see ~/x/y", BASE, true));
    expect(board.sweep).toBe(true);
    expect(keys([...board.targets.values()])).toEqual([`${homedir()}/x/y`]);
  });

  test("URLs spread across one turn add up to a sweep", () => {
    const into = turn();
    absorb(into, extract("LeadPier #1", BASE));
    absorb(into, extract("LeadPier #2", BASE));
    expect(into.sweep).toBe(false);
    absorb(into, extract("LeadPier #3", BASE));
    expect(into.sweep).toBe(true);
  });

  test("observe records file tools, patches, launches, and scanned outputs", () => {
    const into = turn();
    observe(into, { tool: "read_file", input: { Path: "src/a.ts" }, result: {} }, BASE);
    expect(into.files && !into.wrote).toBe(true);
    observe(into, { tool: "edit", input: { path: "/repo/b.ts" }, result: {} }, BASE);
    observe(into, { tool: "patch", input: {}, result: { output: { applied: [{ target: "/repo/c.ts" }] } } }, BASE);
    observe(into, { tool: "subagent", input: {}, result: { content: [{ type: "text", text: `PR: ${ISSUE}` }] } }, BASE);
    observe(into, { tool: "read", input: { path: "/repo/d.md" }, result: { content: "https://x.cogikyo.com" } }, BASE);
    expect(into.wrote && into.launched).toBe(true);
    expect(keys([...into.targets.values()])).toEqual([
      "/repo/src/a.ts",
      "/repo/b.ts",
      "/repo/c.ts",
      "leadpier#88",
      "/repo/d.md",
    ]);
  });

  test("ignored paths do not count as file work", () => {
    const into = turn();
    observe(into, { tool: "write", input: { path: "/tmp/opencode/output/x" }, result: {} }, BASE);
    observe(into, { tool: "read", input: { path: "/repo/node_modules/y/z.js" }, result: {} }, BASE);
    expect(into).toMatchObject({ files: false, wrote: false });
    expect(into.targets.size).toBe(0);
  });

  test("detects the regroup skill", () => {
    expect(regrouped({ tool: "skill", input: { id: "regroup" }, result: {} })).toBe(true);
    expect(regrouped({ tool: "skill", input: {}, result: { metadata: { name: "regroup" } } })).toBe(true);
    expect(regrouped({ tool: "skill", input: { id: "prose" }, result: {} })).toBe(false);
  });
});

describe("match", () => {
  const records = [
    { name: "#88 Partner Status", links: [ISSUE] },
    { name: "LeadPier #88", links: ["https://git.linecode.dev/LeadPier/management/issues/88"] },
    { name: "Dash", links: ["https://dash.cogikyo.com", "/home/me/apps/dash"] },
    { name: "Other", links: ["https://other.cullyn.dev"] },
  ];

  test("prefers the canonical LeadPier name over duplicates", () => {
    expect(match(records, extract("management#88", BASE))).toEqual(["LeadPier #88"]);
  });

  test("matches sites by host and files under a linked directory", () => {
    const found = [...extract("https://dash.cogikyo.com/x", BASE), ...linked(["/home/me/apps/dash/src/a.ts"])];
    expect(match(records, found)).toEqual(["Dash"]);
    expect(match(records, extract("https://nothing.cogikyo.com", BASE))).toEqual([]);
  });

  test("returns at most three names", () => {
    const many = ["a", "b", "c", "d"].map((name) => ({ name, links: ["https://dash.cogikyo.com"] }));
    expect(match(many, extract("https://dash.cogikyo.com", BASE))).toHaveLength(3);
  });
});

describe("applyNotes", () => {
  const messages = [user("m0", "first"), user("m1", "second")];

  test("anchors index 0 only for a turn-1 initial note before compaction", () => {
    const head = applyNotes(messages, [note("initial", "m0")], "");
    expect(texts(head[0])).toEqual(["first", "initial note"]);
    expect(texts(messages[0])).toEqual(["first"]);
    expect(texts(applyNotes(messages, [note("regroup", "m0")], "")[0])).toEqual(["first"]);
    expect(texts(applyNotes(messages, [note("initial", "m0")], "cmp_1")[0])).toEqual(["first"]);
  });

  test("anchors later notes on their own user message", () => {
    const next = applyNotes(messages, [note("emerged", "m1"), note("shift", "gone")], "cmp_1");
    expect(texts(next[1])).toEqual(["second", "emerged note"]);
    expect(next[0]).toBe(messages[0]);
  });
});

describe("state", () => {
  test("a new epoch resets counters but keeps pending regroup and manual detaches", () => {
    const old = state({
      epoch: "",
      initialSent: true,
      pendingRegroup: true,
      manualDetached: ["x"],
      seenTargets: ["y"],
    });
    expect(decode(old, "")).toBe(old);
    const next = decode(old, "cmp_1");
    expect(next).toMatchObject({ epoch: "cmp_1", initialSent: false, pendingRegroup: true, manualDetached: ["x"] });
    expect(next.seenTargets).toEqual([]);
    expect(decode({ epoch: "" }, "").notes).toEqual([]);
  });

  test("deliver spends caps and clears pending regroup", () => {
    const target = extract("LeadPier #1", BASE);
    const next = deliver(state({ pendingRegroup: true }), { kind: "regroup", targets: [] }, note("regroup", "m1"), 5);
    expect(next).toMatchObject({ pendingRegroup: false, lastNudgeAt: 5, notes: [note("regroup", "m1")] });
    const emerged = deliver(state(), { kind: "emerged", targets: target }, note("emerged", "m2"), 6);
    expect(emerged).toMatchObject({ notes: [note("emerged", "m2")], seenTargets: ["leadpier#1"] });
    expect(flowed(state({ pendingRegroup: true }), true, false, 7)).toMatchObject({
      initialSent: true,
      pendingRegroup: false,
      lastNudgeAt: 7,
    });
    expect(flowed(state({ pendingRegroup: true }), false, false, 7).pendingRegroup).toBe(true);
    expect(flowed(state(), true, true, 7).initialSent).toBe(false);
  });

  test("touch records manual detaches and attaches", () => {
    const links = linked([ISSUE]);
    const detached = touch(state({ pendingRegroup: true }), links, true);
    expect(detached).toMatchObject({ manualDetached: ["leadpier#88"], pendingRegroup: false });
    expect(touch({ ...detached, pendingRegroup: true }, links, false)).toMatchObject({
      manualDetached: [],
      seenTargets: ["leadpier#88"],
      pendingRegroup: false,
    });
  });

  test("exempts children, archived, tagged, and refusing sessions", () => {
    const time = {};
    expect(exempt({ time })).toBe(false);
    expect(exempt({ parentID: "ses_p", time })).toBe(true);
    expect(exempt({ time: { archived: 1 } })).toBe(true);
    expect(exempt({ title: "[CLOSED] x", time })).toBe(true);
    expect(exempt({ title: "[RESEARCH] x", time })).toBe(true);
    expect(exempt({ title: "[REFUSALS] x", time })).toBe(true);
    expect(exempt({ title: "[FIX] x", time })).toBe(false);
  });
});

const worked = (text: string, patch: Partial<ReturnType<typeof turn>> = {}) => {
  const into = Object.assign(turn(), patch);
  absorb(into, extract(text, BASE, true));
  return into;
};

describe("milestones", () => {
  const bound = { name: "Dash", links: linked(["https://dash.cogikyo.com"]) };

  test("opening fires on a concrete turn-1 prompt before any compaction", () => {
    expect(opening(state(), `fix ${ISSUE}`, BASE)?.kind).toBe("initial");
    expect(opening(state(), "hello", BASE)).toBeUndefined();
    expect(opening(state({ epoch: "cmp_1" }), `fix ${ISSUE}`, BASE)).toBeUndefined();
    expect(opening(state(), "LeadPier #1, LeadPier #2, LeadPier #3", BASE)).toBeUndefined();
  });

  test("initial arms on concrete non-sweep work while unattached", () => {
    expect(settle(state(), worked("", { files: true }), undefined, 0).arm?.kind).toBe("initial");
    expect(settle(state(), worked("", { launched: true }), undefined, 0).arm?.kind).toBe("initial");
    expect(settle(state(), worked("hi"), undefined, 0).arm).toBeUndefined();
    expect(settle(state(), worked("LeadPier #1 LeadPier #2 LeadPier #3"), undefined, 0).arm).toBeUndefined();
    const dir = state({ manualDetached: ["/home/me/dir"] });
    expect(settle(dir, worked("/home/me/elsewhere.ts", { files: true }), undefined, 0).arm).toBeUndefined();
    expect(settle(dir, worked("/home/me/dir/a.ts", { files: true }), undefined, 0).arm).toBeUndefined();
    expect(settle(dir, worked("", { files: true, launched: true }), undefined, 0).arm).toBeUndefined();
    const web = settle(dir, worked("/home/me/dir/a.ts https://dash.cogikyo.com", { files: true }), undefined, 0);
    expect(web.arm).toEqual({ kind: "initial", targets: extract("https://dash.cogikyo.com", BASE) });
    const sent = state({ initialSent: true, manualDetached: ["/home/me/dir"] });
    expect(settle(sent, worked("/home/me/x.ts", { files: true, wrote: true }), undefined, 1e9).arm).toBeUndefined();
  });

  test("same-turn artifact calls suppress arming and clear a pending regroup", () => {
    const settled = settle(state({ pendingRegroup: true }), worked(ISSUE, { touched: true }), undefined, 0);
    expect(settled).toEqual({ state: state() });
  });

  test("regroup arms unless compaction was started this turn", () => {
    expect(settle(state({ pendingRegroup: true }), turn(), bound, 0).arm?.kind).toBe("regroup");
    expect(settle(state({ pendingRegroup: true }), worked("", { compacting: true }), bound, 0).arm).toBeUndefined();
  });

  test("emerged arms on a brand-new URL or a first write after cooldown", () => {
    const sent = state({ initialSent: true, lastNudgeAt: 1_000 });
    expect(settle(sent, worked(ISSUE), undefined, 1_001).arm?.kind).toBe("emerged");
    expect(settle({ ...sent, seenTargets: ["leadpier#88"] }, worked(ISSUE), undefined, 1_001).arm).toBeUndefined();
    const write = worked("", { wrote: true, files: true });
    expect(settle(sent, write, undefined, 1_001).arm).toBeUndefined();
    const nudged = worked("", { wrote: true, files: true, nudged: true });
    expect(settle(sent, nudged, undefined, 1e9).arm).toBeUndefined();
    expect(settle(sent, worked(ISSUE, { nudged: true }), undefined, 1_001).arm?.kind).toBe("emerged");
    const later = settle(sent, write, undefined, 1_000 + COOLDOWN.emerged);
    expect(later.arm?.kind).toBe("emerged");
    expect(later.state.wrote).toBe(true);
    expect(settle(later.state, write, undefined, 1e9).arm).toBeUndefined();
    const twice = [note("emerged", "m1"), note("emerged", "m2")];
    expect(settle({ ...sent, notes: twice }, worked(ISSUE), undefined, 1e9).arm).toBeUndefined();
  });

  test("shift arms on a new ticket or site outside the bound links, with cooldown and cap", () => {
    const now = COOLDOWN.shift;
    expect(settle(state(), worked(`${ISSUE} https://dash.cogikyo.com/x`), bound, now).arm).toEqual({
      kind: "shift",
      targets: extract(ISSUE, BASE),
    });
    expect(settle(state(), worked("https://dash.cogikyo.com/y"), bound, now).arm).toBeUndefined();
    expect(settle(state(), worked("/home/me/z.ts", { wrote: true }), bound, now).arm).toBeUndefined();
    expect(settle(state({ lastNudgeAt: 1 }), worked(ISSUE), bound, COOLDOWN.shift).arm).toBeUndefined();
    const twice = [note("shift", "m1"), note("shift", "m2")];
    expect(settle(state({ notes: twice }), worked(ISSUE), bound, 1e9).arm).toBeUndefined();
  });

  test("phrase stays silent, direct, and names matches and the canonical ticket name", () => {
    const said = phrase({ kind: "initial", targets: extract(ISSUE, BASE), matches: ["LeadPier #88"] });
    expect(said).toContain(`(\`${ISSUE}\`)`);
    expect(said).toContain('Matching artifacts: "LeadPier #88"; reuse one by name.');
    expect(said).toContain('Name a LeadPier ticket "LeadPier #88".');
    expect(said).toContain("never ask the user via `question`");
    expect(said).toContain("Do not reply to, acknowledge, or mention this note to the user.");
    const shifted = phrase({ kind: "shift", current: "Dash", targets: [], matches: ["Dash"] });
    expect(shifted).toContain('attached to "Dash"');
    expect(shifted).not.toContain("Matching artifacts");
  });
});
