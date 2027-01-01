import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { heldResets } from "./anthropic.ts";
import { cursorUsage } from "./cursor.ts";
import { creditResets, reusable } from "./openai.ts";
import { renderProviderStatus } from "./status.ts";
import { num, record, type HeldReset, type Json } from "./types.ts";
import { xaiUsage } from "./xai.ts";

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

const unread = { held: [], note: "unread: unavailable" };
const expiresAt = "2026-12-10T21:00:00.000Z";

test("Cursor lists resets for the cached team without losing usage on a bad reply", async () => {
  using key = spyOn(fs, "readFile");
  key.mockResolvedValue("fixture");
  let teams = [{ id: 42 }];
  let lookups = 0;
  const headers: (string | null)[] = [];
  let list = Response.json({});
  let expired = false;
  const network: { fetch(url: string, init: RequestInit): Promise<Response> } = globalThis;
  using dashboard = spyOn(network, "fetch");
  dashboard.mockImplementation(async (url, init) => {
    switch (url.split("/").at(-1)) {
      case "exchange_user_api_key":
        return Response.json({ accessToken: "fixture" });
      case "GetCurrentPeriodUsage":
        return Response.json(
          { planUsage: { autoPercentUsed: 10, apiPercentUsed: 20 } },
          { status: expired ? 401 : 200 },
        );
      case "GetSandUsageStatus":
        return Response.json({ usagePercent: 30 });
      case "GetTeams":
        lookups++;
        return Response.json({ teams });
      case "ListSandBankedResets":
        headers.push(new Headers(init.headers).get("x-cursor-team-id"));
        return list;
      default:
        throw new Error("unexpected dashboard request");
    }
  });

  expect((await cursorUsage.load()).resets).toEqual({ held: [], fetchedAt: expect.any(Number) });
  const createdAt = "2026-11-30T00:00:00Z";
  list = Response.json({
    resets: [
      { id: 1, createdAt, expiresAt },
      { id: 2, createdAt, expiresAt },
      { id: 3, createdAt },
    ],
  });
  const held = (await cursorUsage.load()).resets?.held;
  expect(held).toEqual([
    { kind: "full", count: 2, expiresAt },
    { kind: "full", count: 1 },
  ]);
  expect(status(held ?? [], Date.parse(expiresAt))).toContain("resets: full=1");
  expect(lookups).toBe(1);
  expect(headers).toEqual(["42", "42"]);

  async function checkFailure(reply: Response) {
    list = reply;
    const usage = await cursorUsage.load();
    expect(usage.windows.map((w) => w.usedPercent)).toEqual([10, 20, 30]);
    expect(usage.resets).toEqual(unread);
  }
  await checkFailure(new Response(null, { status: 403 }));
  await checkFailure(Response.json({ resets: [{}] }));
  await checkFailure(Response.json(null));

  async function expire() {
    expired = true;
    await cursorUsage.load();
    expired = false;
    headers.length = 0;
  }
  await expire();
  teams = [{ id: 42 }, { id: 43 }];
  expect((await cursorUsage.load()).resets).toEqual(unread);
  expect(lookups).toBe(2);
  expect(headers).toEqual([]);
  await expire();
  teams = [];
  list = Response.json({ resets: [] });
  expect((await cursorUsage.load()).resets).toEqual({ held: [], fetchedAt: expect.any(Number) });
  expect(headers).toEqual([null]);
  await expire();
});

async function loadXai(pool: Json) {
  const auth = { "https://auth.x.ai::fixture": { key: "fixture", expires_at: "2099-01-01T00:00:00Z" } };
  using file = spyOn(fs, "readFile");
  file.mockResolvedValue(JSON.stringify(auth));
  using billing = spyOn(globalThis, "fetch");
  billing
    .mockResolvedValueOnce(Response.json({ creditUsagePercent: 20 }))
    .mockResolvedValueOnce(Response.json({ used: 1, monthlyLimit: 10 }));
  const runner: { spawn(cmd: string[]): Pick<Bun.Subprocess, "stdout" | "exited"> } = Bun;
  using bot = spyOn(runner, "spawn");
  bot.mockReturnValue({
    stdout: new Blob([JSON.stringify([{ pool: "x", ...pool }])]).stream(),
    exited: Promise.resolve(0),
  });
  return await xaiUsage.load();
}

describe("xAI personal Grok Bot resets", () => {
  const ms = Date.parse(expiresAt);
  test.each([
    [0, [], []],
    [2, [], [{ kind: "full", count: 2 }]],
    [
      3,
      [ms, ms],
      [
        { kind: "full", count: 2, expiresAt },
        { kind: "full", count: 1 },
      ],
    ],
  ] satisfies [number, number[], HeldReset[]][])(
    "groups %i resets by expiry, including undated ones",
    async (count, expiriesMs, held) => {
      const usage = await loadXai({ state: "live", percentUsed: 30, bankedResets: { count, expiriesMs } });
      expect(usage.resets).toEqual({ held, fetchedAt: expect.any(Number) });
    },
  );

  test.each([
    { state: "down" },
    { state: "unresponsive" },
    { state: "live", percentUsed: 30, bankedResets: null },
    { state: "live", percentUsed: 30, bankedResets: { count: 1, expiriesMs: [9e15] } },
  ])("preserves usage with unread resets: %j", async (pool) => {
    const usage = await loadXai(pool);
    expect(usage.windows.map((w) => w.usedPercent)).toEqual([20, 10, pool.percentUsed]);
    expect(usage.resets).toEqual(unread);
  });
});

function status(held: HeldReset[], now = NOW) {
  return renderProviderStatus(
    "OpenAI",
    { fetchedAt: NOW, ageMS: 0, windows: [], resets: { held, fetchedAt: NOW } },
    now,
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
