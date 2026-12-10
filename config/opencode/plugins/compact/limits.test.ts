import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin/tui";
import { measure } from "../sessions/context.ts";
import { headroom, start } from "../workflow/state.ts";
import { due, ladder, scale } from "./limits.ts";
import { applyNotes, decodeRecord } from "./nudge.ts";

const CLAUDE = { providerID: "anthropic-personal", id: "claude-opus-5-5" };
const OPENAI = { providerID: "openai", id: "gpt-5.4" };
const XAI = { providerID: "xai", id: "grok-4" };
const GEMINI = { providerID: "google-ai-plan", id: "gemini-4-neon" };
const CURSOR = { providerID: "cursor", id: "claude-sonnet-4" };
const NEUMANN = { providerID: "neumann", id: "qwen3-coder" };

describe("ladder", () => {
  test("returns per-family thresholds and nativeClose flags", () => {
    expect(ladder(CURSOR)).toMatchObject({ note: 120_000, target: 150_000, urge: 165_000, nativeClose: true });
    expect(ladder(NEUMANN)).toMatchObject({ note: 120_000, target: 150_000, urge: 165_000, nativeClose: true });
    expect(ladder({ providerID: "cursor", id: "grok-3" })).toMatchObject({
      note: 120_000,
      target: 150_000,
      urge: 165_000,
      nativeClose: true,
    });
    expect(ladder(OPENAI)).toMatchObject({ note: 300_000, target: 350_000, urge: 375_000, nativeClose: true });
    expect(ladder(XAI)).toMatchObject({ note: 300_000, target: 350_000, urge: 375_000, nativeClose: true });
    expect(ladder({ providerID: "openrouter", id: "grok-4-fast" })).toMatchObject({
      note: 300_000,
      target: 350_000,
      urge: 375_000,
      nativeClose: true,
    });
    expect(ladder(GEMINI)).toMatchObject({ note: 400_000, target: 500_000, urge: 600_000, nativeClose: false });
    expect(ladder({ providerID: "gemini", id: "gemini-2.5-pro" })).toMatchObject({
      note: 400_000,
      target: 500_000,
      urge: 600_000,
      nativeClose: false,
    });
    expect(ladder(CLAUDE)).toMatchObject({ note: 350_000, target: 400_000, urge: 500_000, nativeClose: true });
    expect(ladder({ providerID: "anthropic", id: "claude-sonnet-5-5" })).toMatchObject({
      note: 350_000,
      target: 400_000,
      urge: 500_000,
      nativeClose: true,
    });
    expect(ladder({ providerID: "anthropic-cullyn", id: "claude-opus-5-5" })).toMatchObject({
      note: 350_000,
      target: 400_000,
      urge: 500_000,
      nativeClose: true,
    });
    expect(ladder(undefined)).toMatchObject({ note: 350_000, target: 400_000, urge: 500_000, nativeClose: true });
  });

  test("builds a 3-item levels tuple matching note, target, urge", () => {
    expect(ladder(GEMINI).levels).toEqual([
      { tokens: 400_000, kind: "note" },
      { tokens: 500_000, kind: "target" },
      { tokens: 600_000, kind: "urge" },
    ]);
  });
});

describe("due", () => {
  test("escalates by severity rank across note, target, and urge", () => {
    expect(due(349_999, undefined, CLAUDE)).toBeUndefined();
    expect(due(350_000, undefined, CLAUDE)).toEqual({ tokens: 350_000, kind: "note" });
    expect(due(399_999, "note", CLAUDE)).toBeUndefined();
    expect(due(400_000, "note", CLAUDE)).toEqual({ tokens: 400_000, kind: "target" });
    expect(due(520_000, "note", CLAUDE)).toEqual({ tokens: 500_000, kind: "urge" });
    expect(due(550_000, "urge", CLAUDE)).toBeUndefined();
  });

  test("escalates across model switches using severity rank rather than raw token numbers", () => {
    expect(due(360_000, "note", OPENAI)).toEqual({ tokens: 350_000, kind: "target" });
    expect(due(380_000, "note", OPENAI)).toEqual({ tokens: 375_000, kind: "urge" });
    expect(due(410_000, "target", CLAUDE)).toBeUndefined();
    expect(due(500_000, "target", CLAUDE)).toEqual({ tokens: 500_000, kind: "urge" });
  });
});

describe("decodeRecord legacy cutover", () => {
  test("maps confirmed legacy numeric level records and ignores unconfirmed pending ids", () => {
    expect(decodeRecord({ epoch: "e1", level: 250_000 }, "e1")).toEqual({ epoch: "e1", highest: "note", notes: [] });
    expect(decodeRecord({ epoch: "e1", level: 300_000 }, "e1")).toEqual({ epoch: "e1", highest: "target", notes: [] });
    expect(decodeRecord({ epoch: "e1", level: 350_000 }, "e1")).toEqual({ epoch: "e1", highest: "target", notes: [] });
    expect(decodeRecord({ epoch: "e1", level: 400_000 }, "e1")).toEqual({ epoch: "e1", highest: "urge", notes: [] });
    expect(decodeRecord({ epoch: "e1", level: 400_000, id: "msg_pending" }, "e1")).toEqual({ epoch: "e1", notes: [] });
    expect(decodeRecord({ epoch: "old", level: 400_000 }, "e1")).toEqual({ epoch: "e1", notes: [] });
  });
});

describe("applyNotes", () => {
  test("structurally copies anchored messages while preserving foreign media parts and metadata", () => {
    class ForeignAsset {
      readonly tag = "host-v2.5";
    }
    const asset = new ForeignAsset();
    const original = [
      { id: "m0", role: "user", content: [{ type: "text", text: "<checkpoint>" }] },
      {
        id: "m1",
        role: "user",
        content: [
          { type: "media", media: asset },
          { type: "text", text: "see image" },
        ],
        metadata: { source: "prompt" },
        providerMetadata: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
    ];
    const updated = applyNotes(original, [{ kind: "note", anchorID: "m1", text: "Context note: 350K tokens." }]);

    expect(original[1]?.content).toHaveLength(2);
    expect(updated[0]).toBe(original[0]);
    const item = updated[1];
    expect(item?.content).toHaveLength(3);
    expect(item?.content[0]).toEqual({ type: "media", media: asset });
    expect(item?.metadata).toEqual({ source: "prompt" });
    expect(item?.providerMetadata).toEqual({ anthropic: { cacheControl: { type: "ephemeral" } } });
    expect("native" in item).toBe(false);
    expect(item?.content[2]).toEqual({ type: "text", text: "Context note: 350K tokens." });
  });
});

describe("scale", () => {
  test("returns per-model ladder target for root sessions without querying model list", () => {
    let listed = 0;
    const context = {
      data: {
        location: {
          model: {
            list() {
              listed++;
              return [];
            },
          },
        },
      },
    } as unknown as Plugin.Context;
    type Session = NonNullable<ReturnType<Plugin.Context["data"]["session"]["get"]>>;
    const root = { location: { directory: "/tmp" }, model: GEMINI } as unknown as Session;
    expect(scale(context, root, undefined)).toBe(500_000);
    expect(listed).toBe(0);

    const fallback = { location: { directory: "/tmp" } } as unknown as Session;
    expect(scale(context, fallback, undefined, OPENAI)).toBe(350_000);
    expect(listed).toBe(0);
  });

  test("keeps model threshold calculation for child lanes", () => {
    const context = {
      data: {
        location: {
          model: {
            list: () => [{ providerID: "openai", id: "gpt-5.4", limit: { context: 400_000 } }],
          },
        },
      },
    } as unknown as Plugin.Context;
    type Session = NonNullable<ReturnType<Plugin.Context["data"]["session"]["get"]>>;
    const child = { parentID: "ses_root", location: { directory: "/tmp" }, model: OPENAI } as unknown as Session;
    expect(scale(context, child, 40_000)).toBe(360_000);
  });
});

describe("workflow headroom and sessions context", () => {
  test("headroom uses the supplied model target and says compact target", () => {
    const flow = start(undefined, "Demo\n1 self: First step");
    expect(headroom(flow, 300_000, ladder(GEMINI).target)).toContain("200K until the compact target at 500K");
    expect(headroom(flow, undefined, ladder(OPENAI).target)).toContain("compact target at 350K");
  });

  test("sessions context resolves session_v2.model or assistant reply model synchronously", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "compact-ctx-"));
    const file = path.join(dir, "opencode.db");
    const db = new Database(file);
    try {
      db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, revert TEXT, model TEXT)");
      db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)");
      db.run("INSERT INTO session_v2 (id, model) VALUES ('ses_gemini', ?1), ('ses_reply', NULL)", [
        JSON.stringify(GEMINI),
      ]);
      const tokens = { input: 200_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      db.run(
        "INSERT INTO session_message (id, session_id, type, seq, data) VALUES ('m1', 'ses_gemini', 'assistant', 1, ?1)",
        [JSON.stringify({ tokens, model: CLAUDE })],
      );
      db.run(
        "INSERT INTO session_message (id, session_id, type, seq, data) VALUES ('m2', 'ses_reply', 'assistant', 1, ?1)",
        [JSON.stringify({ tokens, model: OPENAI })],
      );
      db.close();
      expect(measure(file, ["ses_gemini", "ses_reply"])).toEqual({
        ses_gemini: { tokens: 200_000, limit: 500_000 },
        ses_reply: { tokens: 200_000, limit: 350_000 },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
