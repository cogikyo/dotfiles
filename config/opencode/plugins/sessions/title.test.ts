import { describe, expect, test } from "bun:test";
import { RGBA } from "@opentui/core";
import { colors } from "../statusline/palette.ts";
import { glyph, kinds, label, line, tone, type Park, type Wake } from "./park.ts";
import { active, styler, type TitleNode } from "./title.ts";

type TextChild = { text: string };

function makeNode(initialTitle: string, initialFg: RGBA) {
  let children: (string | TextChild)[] = [{ text: initialTitle }];
  const ops: string[] = [];
  let fg = initialFg;

  const node: TitleNode<TextChild> & {
    destroyed: boolean;
    readonly ops: string[];
    getTextChildren(): TextChild[];
    replaceTitle(next: string): void;
    renderText(): string;
  } = {
    destroyed: false,
    ops,
    get isDestroyed() {
      return node.destroyed;
    },
    get fg() {
      return fg;
    },
    set fg(value: RGBA) {
      if (node.destroyed) throw new Error("fg mutated after destroy");
      ops.push("fg");
      fg = value;
    },
    textNode: {
      get children() {
        return children;
      },
      set children(next: (string | TextChild)[]) {
        if (node.destroyed) throw new Error("children mutated after destroy");
        ops.push("children=");
        children = next;
      },
      add(obj: string, index?: number) {
        if (node.destroyed) throw new Error("add called after destroy");
        ops.push(`add:${index}`);
        if (index !== undefined) {
          children.splice(index, 0, obj);
          return index;
        }
        children.push(obj);
        return children.length - 1;
      },
      replace(obj: string, index: number) {
        if (node.destroyed) throw new Error("replace called after destroy");
        ops.push(`replace:${index}`);
        children[index] = obj;
      },
    },
    getTextChildren() {
      return children.filter((child): child is TextChild => typeof child !== "string");
    },
    replaceTitle(next: string) {
      const first = node.getTextChildren()[0];
      if (!first) throw new Error("missing text child");
      first.text = next;
    },
    renderText() {
      return children.map((child) => (typeof child === "string" ? child : child.text)).join("");
    },
  };

  return node;
}

function makePark(wake: Wake): Park {
  return { why: "waiting", next: "continue", wake, resume: false, at: 1_700_000_000_000, by: "ses_pm" };
}

describe("sessions/park glyph and tone", () => {
  test("every wake kind has a glyph and valid palette color, with phone variant for qa", () => {
    const samples: Record<Wake["kind"], Wake> = {
      manual: { kind: "manual" },
      wait: { kind: "wait", at: 1, timer: "aut_1", lapses: 0 },
      time: { kind: "time", at: 1 },
      soak: { kind: "soak", at: 1 },
      usage: { kind: "usage", provider: "openai" },
      council: { kind: "council", seats: ["openai/gpt-6.2-astra"] },
      blocked: { kind: "blocked", on: "ses_peer" },
      qa: { kind: "qa", on: "desk" },
      check: { kind: "check", command: "true" },
      dependency: { kind: "dependency", on: "team confirms QA" },
      work: { kind: "work" },
      personal: { kind: "personal" },
      backburner: { kind: "backburner" },
    };
    expect(new Set<string>(kinds)).toEqual(new Set(Object.keys(samples)));
    for (const kind of kinds) {
      expect(glyph(samples[kind]).length).toBeGreaterThan(0);
      expect(colors[tone[kind]]).toBeInstanceOf(RGBA);
    }
    expect(tone.manual).toBe("brightBlue");
    expect(colors[tone.manual]).toBe(colors.brightBlue);
    expect(glyph({ kind: "qa", on: "phone" })).toBe("\u{f42c}");
    expect(glyph({ kind: "qa", on: "desk" })).toBe("\u{f0379}");
    expect(glyph(samples.dependency)).toBe("\u{f0dd6}");
    expect(tone.dependency).toBe("pink");
    expect(glyph(samples.work)).toBe("\u{f491}");
    expect(tone.work).toBe("brightYellow");
    expect(glyph(samples.personal)).toBe("\u{f46d}");
    expect(tone.personal).toBe("brightGreen");
    expect(glyph(samples.backburner)).toBe("\u{f1a1b}");
    expect(tone.backburner).toBe("muted");
    expect(label(samples.dependency)).toBe("dependency · team confirms QA");
    expect(label(samples.work)).toBe("work");
    expect(label(samples.personal)).toBe("personal");
    expect(label(samples.backburner)).toBe("backburner");
  });

  test("context line names the wake for holds PM reviews", () => {
    expect(line(makePark({ kind: "manual" }))).toContain(" · wakes on Cullyn's word · ");
    expect(line(makePark({ kind: "dependency", on: "team confirms QA" }))).toContain(
      " · wakes on confirmation: team confirms QA · ",
    );
    expect(line(makePark({ kind: "work" }))).toContain(" · wakes on Cullyn saying he's back on paid work · ");
    expect(line(makePark({ kind: "personal" }))).toContain(" · wakes on Cullyn saying he's on personal time · ");
    expect(line(makePark({ kind: "backburner" }))).toContain(
      " · wakes on related active work worth doing alongside it · ",
    );
  });
});

describe("sessions/title active", () => {
  const park = makePark({ kind: "manual" });

  test("returns park only for open top-level sessions", () => {
    expect(active({ title: "Fix Sidebar", metadata: { park } })).toEqual(park);
    expect(active({ title: "[FIX,REFUSALS] Fix Sidebar", metadata: { park } })).toEqual(park);
    expect(active({ metadata: { park } })).toEqual(park);

    expect(active(undefined)).toBeUndefined();
    expect(active({ title: "Fix Sidebar", metadata: {} })).toBeUndefined();
    expect(active({ parentID: "ses_root", title: "Lane", metadata: { park } })).toBeUndefined();
    expect(active({ title: "[CLOSED] Done", metadata: { park } })).toBeUndefined();
    expect(active({ title: "[ARCHIVED,FIX] Old", metadata: { park } })).toBeUndefined();
    expect(active({ title: "[RESEARCH] Notes", metadata: { park } })).toBeUndefined();
  });
});

describe("sessions/title styler", () => {
  const darkBase = RGBA.fromHex("#e2e6f5");
  const lightBase = RGBA.fromHex("#1f2335");

  test("does not touch node when never parked", () => {
    const node = makeNode("Plain Title", darkBase);
    const paint = styler<TextChild>();

    paint.apply(node, undefined, darkBase);
    paint.clear(node, lightBase);

    expect(node.ops).toEqual([]);
    expect(node.fg).toBe(darkBase);
    expect(node.renderText()).toBe("Plain Title");
  });

  test("handles set, wake change, Solid title mutation, theme reload, and unpark", () => {
    const node = makeNode("Sidebar Work", darkBase);
    const paint = styler<TextChild>();

    const timePark = makePark({ kind: "time", at: 1_700_000_060_000 });
    paint.apply(node, timePark, darkBase);
    expect(node.renderText()).toBe(`${glyph(timePark.wake)} Sidebar Work`);
    expect(node.fg).toBe(colors.yellow);
    expect(node.ops).toEqual(["add:0", "fg"]);

    const phonePark = makePark({ kind: "qa", on: "phone" });
    paint.apply(node, phonePark, darkBase);
    expect(node.renderText()).toBe(`${glyph(phonePark.wake)} Sidebar Work`);
    expect(node.fg).toBe(colors.sky);
    expect(node.ops).toEqual(["add:0", "fg", "replace:0", "fg"]);

    node.replaceTitle("Renamed Sidebar");
    expect(node.renderText()).toBe(`${glyph(phonePark.wake)} Renamed Sidebar`);

    node.fg = lightBase;
    node.ops.length = 0;
    paint.apply(node, phonePark, lightBase);
    expect(node.fg).toBe(colors.sky);
    expect(node.renderText()).toBe(`${glyph(phonePark.wake)} Renamed Sidebar`);
    expect(node.ops).toEqual(["fg"]);

    node.ops.length = 0;
    paint.apply(node, undefined, lightBase);
    expect(node.renderText()).toBe("Renamed Sidebar");
    expect(node.fg).toBe(lightBase);
    expect(node.ops).toEqual(["children=", "fg"]);

    node.ops.length = 0;
    paint.apply(node, undefined, darkBase);
    expect(node.ops).toEqual([]);
  });

  test("recovers cleanly if prefix is displaced or cleared externally", () => {
    const node = makeNode("Displaced", darkBase);
    const paint = styler<TextChild>();
    const soakPark = makePark({ kind: "soak", at: 1 });
    const blockedPark = makePark({ kind: "blocked", on: "ses_other" });

    paint.apply(node, soakPark, darkBase);
    node.textNode.children = [{ text: "[prefix] " }, ...node.textNode.children];
    paint.apply(node, blockedPark, darkBase);
    expect(node.renderText()).toBe(`${glyph(blockedPark.wake)} [prefix] Displaced`);
    expect(node.fg).toBe(colors.red);

    node.textNode.children = [{ text: "Fresh" }];
    paint.apply(node, blockedPark, darkBase);
    expect(node.renderText()).toBe(`${glyph(blockedPark.wake)} Fresh`);

    node.textNode.children = [{ text: "Cleared Externally" }];
    paint.clear(node, darkBase);
    expect(node.renderText()).toBe("Cleared Externally");
    expect(node.fg).toBe(darkBase);
  });

  test("restores prefix and fg on cleanup and ignores destroyed nodes", () => {
    const node = makeNode("Cleanup Target", darkBase);
    const paint = styler<TextChild>();
    const usagePark = makePark({ kind: "usage", provider: "openai" });

    paint.apply(node, usagePark, darkBase);
    expect(node.renderText()).toBe(`${glyph(usagePark.wake)} Cleanup Target`);
    expect(node.fg).toBe(colors.green);

    paint.clear(node, lightBase);
    expect(node.renderText()).toBe("Cleanup Target");
    expect(node.fg).toBe(lightBase);

    paint.apply(node, usagePark, darkBase);
    node.destroyed = true;
    node.ops.length = 0;

    expect(() => paint.apply(node, makePark({ kind: "check", command: "true" }), darkBase)).not.toThrow();
    expect(() => paint.clear(node, lightBase)).not.toThrow();
    expect(node.ops).toEqual([]);
  });
});
