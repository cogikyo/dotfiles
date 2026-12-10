import { describe, expect, test } from "bun:test";
import { colabUsage } from "./colab.ts";
import { cachedUsage } from "./poll.ts";
import { usageProviders } from "./providers.ts";
import { HOUR_MS, WEEK_MS } from "./types.ts";
import { displayRows } from "./view.ts";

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

  test("colab error without explicit placeholders still derives C placeholder label", () => {
    expect(
      displayRows({
        id: "colab",
        label: "Colab",
        note: "timeout",
        noteKind: "error",
        windows: [{ label: "C", usedPercent: 25, units: { balance: 750, rate: 1.25 } }],
      }),
    ).toEqual({ windows: [], placeholders: ["C"] });
  });

  test("colab RPC-unavailable empty-window row uses C placeholder with or without explicit placeholders", () => {
    expect(
      displayRows({
        id: "colab",
        label: "Colab",
        windows: [],
        note: "unavailable",
        noteKind: "error",
      }),
    ).toEqual({ windows: [], placeholders: ["C"] });

    expect(
      displayRows({
        id: usageProviders.colab.id,
        label: usageProviders.colab.label,
        placeholders: Array.from(usageProviders.colab.placeholders),
        windows: [],
        note: "unavailable",
        noteKind: "error",
      }),
    ).toEqual({ windows: [], placeholders: ["C"] });
  });

  test("healthy colab renders its C unit window", () => {
    const shown = displayRows({
      id: "colab",
      label: "Colab",
      placeholders: ["C"],
      windows: [{ label: "C", usedPercent: 25, units: { balance: 750, rate: 1.25 } }],
    });
    expect(shown.windows).toHaveLength(1);
    expect(shown.windows[0]?.window).toEqual({ label: "C", usedPercent: 25, units: { balance: 750, rate: 1.25 } });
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
});
