import { describe, expect, test } from "bun:test";
import { colabUsage } from "./colab.ts";
import { cachedUsage } from "./poll.ts";
import { HOUR_MS, WEEK_MS } from "./types.ts";
import { displayResets, displayRows } from "./view.ts";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

describe("usage/view displayRows", () => {
  test("colab error with cached units falls back to C placeholder instead of stale units", () => {
    const snapshot = cachedUsage(colabUsage, {
      fetchedAt: NOW - 60_000,
      error: "exit 1",
      usage: {
        id: "colab",
        label: "Colab",
        windows: [{ label: "C", usedPercent: 25, units: { balance: 750, rate: 1.25 } }],
      },
    });
    expect(snapshot.note).toBe("exit 1");
    expect(snapshot.noteKind).toBe("error");
    expect(displayRows(snapshot)).toEqual({ windows: [], placeholders: ["C"] });
  });

  test("rate-limit provider error keeps cached windows visible beside header error note", () => {
    const shown = displayRows({
      id: "openai",
      label: "OpenAI",
      note: "429",
      noteKind: "error",
      windows: [
        { label: "H", usedPercent: 20, resetAt: new Date(NOW + HOUR_MS).toISOString(), period: 5 * HOUR_MS },
        { label: "W", usedPercent: 40, resetAt: new Date(NOW + 2 * 24 * HOUR_MS).toISOString(), period: WEEK_MS },
      ],
    });
    expect(shown.windows.map(({ window }) => window.label)).toEqual(["H", "W"]);
  });

  test("hides inactive Anthropic F windows and fable resets while keeping full resets and notes", () => {
    const future = new Date(NOW + 2 * 24 * HOUR_MS).toISOString();
    const past = new Date(NOW - HOUR_MS).toISOString();
    const expFable = new Date(NOW + 24 * HOUR_MS).toISOString();
    const expFull = new Date(NOW + 48 * HOUR_MS).toISOString();
    const weekly = { label: "W", usedPercent: 40, resetAt: future, period: WEEK_MS };

    for (const fable of [
      { label: "F", usedPercent: 0, resetAt: future, period: WEEK_MS },
      { label: "F", usedPercent: 0.4, resetAt: future, period: WEEK_MS },
      { label: "F", usedPercent: 30, resetAt: past, period: WEEK_MS },
    ]) {
      const provider = {
        id: "anthropic-cullyn",
        label: "Anthropic [Cullyn]",
        note: "429",
        noteKind: "error" as const,
        windows: [weekly, fable],
        resets: { held: [{ kind: "fable" as const, count: 2, expiresAt: expFable }] },
      };
      expect(displayRows(provider, NOW).windows.map(({ window }) => window.label)).toEqual(["W"]);
      expect(displayResets(provider, NOW)).toBeUndefined();
      expect(
        displayResets(
          {
            ...provider,
            resets: {
              held: [
                { kind: "fable", count: 2, expiresAt: expFable },
                { kind: "full", count: 1, expiresAt: expFull },
              ],
            },
          },
          NOW,
        ),
      ).toEqual({ held: [{ kind: "full", count: 1, expiresAt: expFull }] });
      expect(displayResets({ ...provider, resets: { held: [], note: "unread: surface" } }, NOW)).toEqual({
        note: "unread: surface",
        held: [],
      });
    }

    const active = {
      id: "anthropic-personal",
      label: "Anthropic [Cogikyo]",
      windows: [weekly, { label: "F", usedPercent: 1, resetAt: future, period: WEEK_MS }],
      resets: {
        held: [
          { kind: "fable" as const, count: 2, expiresAt: expFable },
          { kind: "full" as const, count: 1, expiresAt: expFull },
        ],
      },
    };
    expect(displayRows(active, NOW).windows.map(({ window }) => window.label)).toEqual(["W", "F"]);
    expect(displayResets(active, NOW)).toEqual({ held: active.resets.held });
  });
});
