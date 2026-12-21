import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { heldResets } from "./anthropic.ts";
import { creditResets, reusable } from "./openai.ts";
import { renderProviderStatus } from "./status.ts";
import { num, record, type HeldReset, type Json } from "./types.ts";

const NOW = Date.parse("2026-12-03T21:00:00Z");

function fixture(name: string): Json {
  const json = record(JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8")));
  if (!json) throw new Error(`${name} is not a JSON object`);
  return json;
}

function anthropic(name: string) {
  return heldResets(record(fixture(name).cedar_ember), NOW);
}

describe("Anthropic cedar_ember", () => {
  test("holds unpaused grants with resets left and reads Fable from gives_back_weekly", () => {
    expect(anthropic("anthropic-eligible.json")).toEqual({
      held: [
        { kind: "full", count: 1, expiresAt: "2026-12-10T22:00:00.000Z" },
        { kind: "fable", count: 2, expiresAt: "2027-03-09T07:59:00.000Z" },
      ],
      fetchedAt: NOW,
    });
  });

  test("notes a surface-ineligible response as unread", () => {
    expect(anthropic("anthropic-surface.json")).toEqual({ held: [], note: "unread: surface" });
  });

  test("notes a response without cedar_ember as unread", () => {
    const payload: Json = {};
    expect(heldResets(record(payload.cedar_ember), NOW)).toEqual({ held: [], note: "unread: missing" });
  });

  test("reads other ineligible reasons as nothing held", () => {
    const block = { eligible: false, ineligible_reason: "no_grant", grants: [] };
    expect(heldResets(block, NOW)).toEqual({ held: [], fetchedAt: NOW });
  });
});

describe("OpenAI reset credits", () => {
  const count = num(record(fixture("openai-usage.json").rate_limit_reset_credits)?.available_count) ?? 0;

  test("fills a capped credit list up to available_count", () => {
    expect(creditResets(count, fixture("openai-credits.json"), NOW)).toEqual({
      held: [
        { kind: "full", count: 1, expiresAt: "2026-12-12T12:00:00.123Z" },
        { kind: "full", count: 1, expiresAt: "2026-12-26T06:00:00.000Z" },
        { kind: "full", count: 1 },
      ],
      fetchedAt: NOW,
    });
  });

  test("skips credits that are not available and keeps a null expiry", () => {
    expect(creditResets(2, fixture("openai-credits-mixed.json"), NOW)).toEqual({
      held: [
        { kind: "full", count: 1, expiresAt: "2026-12-12T12:00:00.123Z" },
        { kind: "full", count: 1 },
      ],
      fetchedAt: NOW,
    });
  });

  test("merges a listed null expiry with the capped remainder", () => {
    expect(creditResets(3, fixture("openai-credits-mixed.json"), NOW).held).toEqual([
      { kind: "full", count: 1, expiresAt: "2026-12-12T12:00:00.123Z" },
      { kind: "full", count: 2 },
    ]);
  });

  test("reuses cached expiries only while the count matches and none has expired", () => {
    const previous = creditResets(count, fixture("openai-credits.json"), NOW);
    expect(reusable(previous, count, NOW)).toBe(previous);
    expect(reusable(previous, count - 1, NOW)).toBeUndefined();
    expect(reusable(previous, count, Date.parse("2026-12-12T12:00:00.123Z"))).toBeUndefined();
  });
});

function status(held: HeldReset[]) {
  return renderProviderStatus(
    "OpenAI",
    { fetchedAt: NOW, ageMS: 0, windows: [], resets: { held, fetchedAt: NOW } },
    NOW,
  );
}

describe("usage_status resets", () => {
  const expired = { kind: "full", count: 1, expiresAt: "2026-12-03T20:00:00.000Z" } as const;
  const live = { kind: "full", count: 1, expiresAt: "2026-12-10T21:00:00.000Z" } as const;

  test("lists only held resets that have not expired", () => {
    const line = status([expired, live]);
    expect(line).toContain(`resets: full=1 expires=${live.expiresAt}`);
    expect(line).not.toContain(expired.expiresAt);
  });

  test("shows none once every held reset has expired", () => {
    expect(status([expired])).toContain("resets: none");
  });
});
