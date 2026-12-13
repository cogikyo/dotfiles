import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { cacheDir, writeProviderCache, type CachedProviderUsage } from "./cache.ts";
import { usageProviderList, usageProviders } from "./providers.ts";
import { Definition } from "./rpc.ts";
import { readUsageStatus, renderUsageStatus } from "./status.ts";
import { HOUR_MS, WEEK_MS } from "./types.ts";

const BASE = Date.parse("2026-12-05T12:00:00.000Z");
const originalCacheHome = process.env.XDG_CACHE_HOME;
const root = mkdtempSync(path.join(tmpdir(), "usage-status-"));
let suiteIndex = 0;

afterAll(() => {
  if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalCacheHome;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  suiteIndex += 1;
  process.env.XDG_CACHE_HOME = path.join(root, `case-${suiteIndex}`, "cache");
  await fs.mkdir(process.env.XDG_CACHE_HOME, { recursive: true });
});

function expectValid<T>(schema: StandardSchemaV1<unknown, T>, value: unknown): T {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("expected synchronous schema validation");
  expect(result.issues).toBeUndefined();
  if (result.issues) throw new Error(result.issues.map((issue) => issue.message).join("; "));
  return result.value;
}

function seedOpenAI(now: number): CachedProviderUsage {
  return {
    fetchedAt: now,
    usage: {
      id: "openai",
      label: "OpenAI",
      windows: [
        {
          label: "H",
          usedPercent: 30,
          resetAt: new Date(now + 2 * HOUR_MS).toISOString(),
          period: 5 * HOUR_MS,
          projection: { basis: "recent", rate: 5, span: HOUR_MS, percent: 40 },
        },
        {
          label: "W",
          usedPercent: 60,
          resetAt: new Date(now + 2 * 24 * HOUR_MS).toISOString(),
          period: WEEK_MS,
          projection: { basis: "recent", rate: 1.5, span: 24 * HOUR_MS, percent: 132, runOut: now + 26 * HOUR_MS },
        },
      ],
      resets: {
        fetchedAt: now,
        held: [
          { kind: "full", count: 1, expiresAt: new Date(now - 1_000).toISOString() },
          { kind: "full", count: 2, expiresAt: new Date(now + 3 * 24 * HOUR_MS).toISOString() },
        ],
      },
    },
  };
}

async function seedBaseline() {
  await writeProviderCache("openai", seedOpenAI(BASE));
  await writeProviderCache("colab", {
    fetchedAt: BASE,
    usage: {
      id: "colab",
      label: "Colab",
      windows: [{ label: "C", usedPercent: 25, units: { balance: 750, rate: 1.25 } }],
    },
  });
  await writeProviderCache("anthropic-personal", {
    fetchedAt: BASE,
    usage: {
      id: "anthropic-personal",
      label: "Anthropic [Cogikyo]",
      windows: [
        {
          label: "W",
          usedPercent: 100,
          resetAt: new Date(BASE + 3 * 24 * HOUR_MS).toISOString(),
          period: WEEK_MS,
          projection: { basis: "recent", rate: 2, span: 24 * HOUR_MS, percent: 100 },
        },
      ],
      resets: { held: [], note: "unread: surface" },
    },
  });
}

test("usage.status returns all 9 entries with windows, units, projections, and deadlines", async () => {
  await seedBaseline();

  const status = expectValid(Definition.methods.status.output, await readUsageStatus(BASE));
  expect(status.observedAt).toBe(new Date(BASE).toISOString());
  expect(status.providers.map((p) => p.id)).toEqual(usageProviderList.map((p) => p.id));

  const byID = new Map(status.providers.map((p) => [p.id, p]));
  expect(byID.get("openai")).toEqual({
    id: "openai",
    label: "OpenAI [Cogikyo]",
    fresh: true,
    fetchedAt: new Date(BASE).toISOString(),
    ageMS: 0,
    staleAfterMS: usageProviders.openai.staleAfterMS,
    staleAt: new Date(BASE + usageProviders.openai.staleAfterMS).toISOString(),
    windows: [
      {
        label: "H",
        current: true,
        postReset: false,
        usedPercent: 30,
        resetAt: new Date(BASE + 2 * HOUR_MS).toISOString(),
        period: 5 * HOUR_MS,
      },
      {
        label: "W",
        current: true,
        postReset: false,
        usedPercent: 60,
        resetAt: new Date(BASE + 2 * 24 * HOUR_MS).toISOString(),
        period: WEEK_MS,
        projection: {
          basis: "recent",
          rate: 1.5,
          spanMS: 24 * HOUR_MS,
          percent: 132,
          runOutAt: new Date(BASE + 26 * HOUR_MS).toISOString(),
          verdict: "out",
        },
      },
    ],
    resets: {
      fetchedAt: new Date(BASE).toISOString(),
      held: [{ kind: "full", count: 2, expiresAt: new Date(BASE + 3 * 24 * HOUR_MS).toISOString() }],
    },
    overclock: {
      on: true,
      source: "auto",
      auto: { kind: "full", count: 2, expiresAt: new Date(BASE + 3 * 24 * HOUR_MS).toISOString() },
    },
  });
  expect(byID.get("colab")).toEqual({
    id: "colab",
    label: "Colab [Cogikyo]",
    host: "agy",
    fresh: true,
    fetchedAt: new Date(BASE).toISOString(),
    ageMS: 0,
    staleAfterMS: usageProviders.colab.staleAfterMS,
    staleAt: new Date(BASE + usageProviders.colab.staleAfterMS).toISOString(),
    windows: [{ label: "C", current: true, postReset: false, usedPercent: 25, units: { balance: 750, rate: 1.25 } }],
  });
  expect(byID.get("colab")?.overclock).toBeUndefined();
  expect(byID.get("anthropic-personal")?.windows[0]?.projection).toBeUndefined();
  expect(byID.get("anthropic-personal")?.resets).toEqual({ held: [], note: "unread: surface" });
  expect(byID.get("cursor")?.issue).toBe("missing");
  expect(byID.get("agy")?.issue).toBe("missing");
  expect(byID.get("agy")?.overclock).toBeUndefined();
});

test("usage.status strips raw cache errors, unsafe reset notes, and malformed entries", async () => {
  const wReset = new Date(BASE + 3 * 24 * HOUR_MS).toISOString();
  await writeProviderCache("anthropic", {
    fetchedAt: BASE,
    error: `Bearer sk-live-secret-token ${"x".repeat(500)}`,
    usage: {
      id: "anthropic",
      label: "Anthropic [Trend]",
      windows: [
        {
          label: "W",
          usedPercent: 45,
          resetAt: wReset,
          period: WEEK_MS,
          projection: { basis: "reset", rate: 0.4, span: 24 * HOUR_MS, percent: 70 },
        },
      ],
      resets: { held: [], note: "Bearer leaked-secret\nstack trace" },
    },
  });
  await writeProviderCache("xai", { fetchedAt: BASE + 10_000, usage: { id: "xai", label: "xAI", windows: [] } });
  await fs.writeFile(path.join(cacheDir(), "cursor.json"), "{bad json", "utf8");

  const status = expectValid(Definition.methods.status.output, await readUsageStatus(BASE));
  const byID = new Map(status.providers.map((p) => [p.id, p]));
  expect(byID.get("anthropic")?.fresh).toBe(false);
  expect(byID.get("anthropic")?.issue).toBe("error");
  expect(byID.get("anthropic")?.windows[0]).toEqual({
    label: "W",
    current: false,
    postReset: false,
    resetAt: wReset,
    period: WEEK_MS,
  });
  expect(byID.get("anthropic")?.resets).toEqual({ held: [], note: "unread" });
  expect(byID.get("cursor")?.issue).toBe("malformed");
  expect(byID.get("xai")?.issue).toBe("malformed");

  const serialized = JSON.stringify(status);
  expect(serialized).not.toContain("sk-live-secret-token");
  expect(serialized).not.toContain("leaked-secret");
});

test("usage.status enforces exact stale and reset boundaries consistently with renderUsageStatus", async () => {
  const staleAfter = usageProviders.openai.staleAfterMS;
  const hReset = BASE + 30_000;
  const wReset = BASE + 24 * HOUR_MS;
  await writeProviderCache("openai", {
    fetchedAt: BASE,
    usage: {
      id: "openai",
      label: "OpenAI",
      windows: [
        { label: "H", usedPercent: 20, resetAt: new Date(hReset).toISOString(), period: 5 * HOUR_MS },
        {
          label: "W",
          usedPercent: 40,
          resetAt: new Date(wReset).toISOString(),
          period: WEEK_MS,
          projection: { basis: "reset", rate: 0.5, span: 24 * HOUR_MS, percent: 75 },
        },
      ],
    },
  });
  await writeProviderCache("colab", {
    fetchedAt: BASE,
    usage: {
      id: "colab",
      label: "Colab",
      windows: [{ label: "C", usedPercent: 10, units: { balance: 900, rate: 2 } }],
    },
  });

  const beforeH = (await readUsageStatus(hReset - 1)).providers.find((p) => p.id === "openai")?.windows[0];
  expect(beforeH).toMatchObject({ postReset: false, current: true, usedPercent: 20 });

  const atReset = (await readUsageStatus(hReset)).providers.find((p) => p.id === "openai");
  expect(atReset?.fresh).toBe(true);
  expect(atReset?.windows[0]).toEqual({
    label: "H",
    current: false,
    postReset: true,
    resetAt: new Date(hReset).toISOString(),
    period: 5 * HOUR_MS,
  });
  expect(atReset?.windows[1]).toMatchObject({ current: true, usedPercent: 40 });
  expect(atReset?.windows[1]?.projection?.verdict).toBe("spare");
  expect(await renderUsageStatus(hReset)).toContain("OpenAI [Cogikyo] [fresh+post-reset]");

  const freshEdge = (await readUsageStatus(BASE + staleAfter)).providers.find((p) => p.id === "openai");
  expect(freshEdge).toMatchObject({
    fresh: true,
    ageMS: staleAfter,
    staleAt: new Date(BASE + staleAfter).toISOString(),
  });
  expect(freshEdge?.windows[1]).toMatchObject({ current: true, usedPercent: 40 });

  const pastStale = (await readUsageStatus(BASE + staleAfter + 1)).providers.find((p) => p.id === "openai");
  expect(pastStale).toMatchObject({
    fresh: false,
    issue: "stale",
    ageMS: staleAfter + 1,
    staleAt: new Date(BASE + staleAfter).toISOString(),
  });
  expect(pastStale?.windows[1]).toEqual({
    label: "W",
    current: false,
    postReset: false,
    resetAt: new Date(wReset).toISOString(),
    period: WEEK_MS,
  });
  expect(await renderUsageStatus(BASE + staleAfter + 1)).toContain("OpenAI [Cogikyo] [stale]");

  const colabTTL = usageProviders.colab.staleAfterMS;
  const colabFresh = (await readUsageStatus(BASE + colabTTL)).providers.find((p) => p.id === "colab");
  expect(colabFresh?.windows[0]?.units).toEqual({ balance: 900, rate: 2 });
  const colabStale = (await readUsageStatus(BASE + colabTTL + 1)).providers.find((p) => p.id === "colab");
  expect(colabStale?.issue).toBe("stale");
  expect(colabStale?.windows[0]).toEqual({ label: "C", current: false, postReset: false });
});

test("usage.status tracks auto-overclock 7-day window and manual expiry boundaries", async () => {
  const expiry = BASE + WEEK_MS;
  const until = new Date(BASE + HOUR_MS).toISOString();
  const overrideFile = path.join(cacheDir(), "overclock", "openai.json");
  await writeProviderCache("openai", {
    fetchedAt: BASE,
    usage: {
      id: "openai",
      label: "OpenAI",
      windows: [
        { label: "W", usedPercent: 20, resetAt: new Date(BASE + 2 * 24 * HOUR_MS).toISOString(), period: WEEK_MS },
      ],
      resets: { held: [{ kind: "fable", count: 1, expiresAt: new Date(expiry).toISOString() }], fetchedAt: BASE },
    },
  });

  expect((await readUsageStatus(BASE - 1)).providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: false,
    source: "none",
  });
  expect((await readUsageStatus(BASE)).providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: true,
    source: "auto",
    auto: { kind: "fable", count: 1, expiresAt: new Date(expiry).toISOString() },
  });

  await fs.mkdir(path.dirname(overrideFile), { recursive: true });
  await fs.writeFile(overrideFile, JSON.stringify({ on: false, until }), "utf8");

  expect((await readUsageStatus(BASE + HOUR_MS - 1)).providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: false,
    source: "manual",
    until,
    auto: { kind: "fable", count: 1, expiresAt: new Date(expiry).toISOString() },
  });
  expect((await readUsageStatus(BASE + HOUR_MS)).providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: true,
    source: "auto",
    auto: { kind: "fable", count: 1, expiresAt: new Date(expiry).toISOString() },
  });
  const afterExpiry = (await readUsageStatus(expiry)).providers.find((p) => p.id === "openai");
  expect(afterExpiry?.resets?.held).toEqual([]);
  expect(afterExpiry?.overclock).toEqual({ on: false, source: "none" });
});
