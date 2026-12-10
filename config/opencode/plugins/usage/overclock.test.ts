import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cacheDir } from "./cache.ts";
import { isTarget } from "./overclock.ts";
import { usageProviderList } from "./providers.ts";
import { createUsageService } from "./server.ts";
import { readUsageStatus } from "./status.ts";
import { HOUR_MS, WEEK_MS, type ProviderAdapter, type ProviderUsage } from "./types.ts";

const originalCacheHome = process.env.XDG_CACHE_HOME;
const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;
const root = mkdtempSync(path.join(tmpdir(), "usage-overclock-"));
let suiteIndex = 0;

afterAll(() => {
  if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalCacheHome;
  if (originalRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = originalRuntimeDir;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  suiteIndex += 1;
  const dir = path.join(root, `case-${suiteIndex}`);
  process.env.XDG_CACHE_HOME = path.join(dir, "cache");
  process.env.XDG_RUNTIME_DIR = path.join(dir, "run");
  await fs.mkdir(process.env.XDG_CACHE_HOME, { recursive: true });
  await fs.mkdir(process.env.XDG_RUNTIME_DIR, { recursive: true });
});

function makeRpcError(type: string, message: string, data?: unknown) {
  return { type, message, data };
}

function callContext() {
  return { signal: new AbortController().signal, error: makeRpcError } as never;
}

function overridePath(providerID: string) {
  return path.join(cacheDir(), "overclock", `${providerID}.json`);
}

function overclockLockPath(providerID: string) {
  return path.join(process.env.XDG_RUNTIME_DIR!, "opencode", `usage-sidebar-overclock-${providerID}.lock`);
}

function mockAdapters(
  now: number,
  overrides: Partial<Record<string, () => Promise<ProviderUsage>>> = {},
): { adapters: ProviderAdapter[]; calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  const adapters = usageProviderList.map((spec): ProviderAdapter => {
    calls[spec.id] = 0;
    return {
      id: spec.id,
      label: spec.label,
      poll: {
        minFetchIntervalMS: 60_000,
        errorBackoffMS: 60_000,
        warnBackoffMS: 0,
        rateLimitBackoffMS: 60_000,
        staleAfterMS: spec.staleAfterMS,
      },
      load: async () => {
        calls[spec.id] += 1;
        const custom = overrides[spec.id];
        if (custom) return custom();
        return {
          id: spec.id,
          label: spec.label,
          windows:
            spec.id === "colab"
              ? [{ label: "C", usedPercent: 20, units: { balance: 800, rate: 1 } }]
              : [
                  {
                    label: "W",
                    usedPercent: 35,
                    resetAt: new Date(now + 3 * 24 * HOUR_MS).toISOString(),
                    period: WEEK_MS,
                  },
                ],
        };
      },
    };
  });
  return { adapters, calls };
}

test("gemini and hosted colab opt out of overclock targets", () => {
  expect(usageProviderList).toHaveLength(9);
  expect(isTarget("gemini")).toBe(false);
  expect(isTarget("colab")).toBe(false);
  expect(isTarget("openai")).toBe(true);
});

test("two independent locations serialize concurrent flips from off twice to final off", async () => {
  const start = Date.now();
  const locA = createUsageService(
    mockAdapters(start).adapters,
    async () => undefined,
    () => start + 1_000,
  );
  const locB = createUsageService(
    mockAdapters(start).adapters,
    async () => undefined,
    () => start + 1_000,
  );
  await Promise.all([locA.handlers.list({}, callContext()), locB.handlers.list({}, callContext())]);

  await Promise.all([
    locA.handlers.overclock({ providerID: "openai" }, callContext()),
    locB.handlers.overclock({ providerID: "openai" }, callContext()),
  ]);

  expect(await fs.stat(overridePath("openai")).catch(() => undefined)).toBeUndefined();
  const status = await readUsageStatus(start + 1_000);
  expect(status.providers.find((p) => p.id === "openai")?.overclock).toEqual({ on: false, source: "none" });
  expect(await locA.contextLine()).toBeUndefined();
  expect(await locB.contextLine()).toBeUndefined();
});

test("two independent locations keep repeated explicit set-off stable", async () => {
  const start = Date.now();
  const expiry = new Date(start + 2 * 24 * HOUR_MS).toISOString();
  const wReset = new Date(start + 4 * 24 * HOUR_MS).toISOString();
  const openaiWithAuto = async (): Promise<ProviderUsage> => ({
    id: "openai",
    label: "OpenAI",
    windows: [{ label: "W", usedPercent: 30, resetAt: wReset, period: WEEK_MS }],
    resets: { held: [{ kind: "full", count: 1, expiresAt: expiry }], fetchedAt: start },
  });
  let now = start + 1_000;
  const locA = createUsageService(
    mockAdapters(start, { openai: openaiWithAuto }).adapters,
    async () => undefined,
    () => now,
  );
  const locB = createUsageService(
    mockAdapters(start, { openai: openaiWithAuto }).adapters,
    async () => undefined,
    () => now,
  );
  await Promise.all([locA.handlers.list({}, callContext()), locB.handlers.list({}, callContext())]);

  const [resA, resB] = await Promise.all([
    locA.handlers.setOverclock({ providerID: "openai", on: false }, callContext()),
    locB.handlers.setOverclock({ providerID: "openai", on: false }, callContext()),
  ]);
  expect("providers" in resA && resA.providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: false,
    source: "manual",
    until: wReset,
    auto: { kind: "full", count: 1, expiresAt: expiry },
  });
  expect("providers" in resB && resB.providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: false,
    source: "manual",
    until: wReset,
    auto: { kind: "full", count: 1, expiresAt: expiry },
  });
  const statBefore = await fs.stat(overridePath("openai"));

  now += 20_000;
  await locA.handlers.setOverclock({ providerID: "openai", on: false }, callContext());
  expect((await fs.stat(overridePath("openai"))).mtimeMs).toBe(statBefore.mtimeMs);

  await Promise.all([
    locA.handlers.setOverclock({ providerID: "cursor", on: false }, callContext()),
    locB.handlers.setOverclock({ providerID: "cursor", on: false }, callContext()),
  ]);
  expect(await fs.stat(overridePath("cursor")).catch(() => undefined)).toBeUndefined();
});

test("lock contention never reports unwritten success and dead-PID lock recovers cleanly", async () => {
  const start = Date.now();
  const service = createUsageService(
    mockAdapters(start).adapters,
    async () => undefined,
    () => start + 1_000,
  );
  await service.handlers.list({}, callContext());

  const lockFile = overclockLockPath("openai");
  await fs.mkdir(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, token: "live-holder" }), "utf8");

  const setErr = await service.handlers.setOverclock({ providerID: "openai", on: true }, callContext()).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(setErr).toBeInstanceOf(Error);
  expect(setErr instanceof Error ? setErr.message : "").toContain("lock busy");
  expect(await fs.stat(overridePath("openai")).catch(() => undefined)).toBeUndefined();

  const toggleErr = await service.handlers.overclock({ providerID: "openai" }, callContext()).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(toggleErr).toBeInstanceOf(Error);
  expect(await fs.stat(overridePath("openai")).catch(() => undefined)).toBeUndefined();

  await fs.writeFile(lockFile, JSON.stringify({ pid: 999_999_999, token: "dead-holder" }), "utf8");
  const recovered = await service.handlers.setOverclock({ providerID: "openai", on: true }, callContext());
  expect("providers" in recovered && recovered.providers.find((p) => p.id === "openai")?.overclock?.on).toBe(true);
  expect(await fs.stat(overridePath("openai"))).toBeDefined();
  expect(await fs.stat(lockFile).catch(() => undefined)).toBeUndefined();
});

test("second location context hook observes newly committed clock without polling", async () => {
  const start = Date.now();
  const mockA = mockAdapters(start);
  const mockB = mockAdapters(start);
  const locA = createUsageService(
    mockA.adapters,
    async () => undefined,
    () => start + 1_000,
  );
  const locB = createUsageService(
    mockB.adapters,
    async () => undefined,
    () => start + 1_000,
  );
  await Promise.all([locA.handlers.list({}, callContext()), locB.handlers.list({}, callContext())]);

  const locBPollsBefore = { ...mockB.calls };
  expect(await locB.contextLine()).toBeUndefined();

  await locA.handlers.setOverclock({ providerID: "openai", on: true }, callContext());
  expect(await locB.contextLine()).toContain("Overclock is on for openai");
  expect(mockB.calls).toEqual(locBPollsBefore);

  await locA.handlers.setOverclock({ providerID: "openai", on: false }, callContext());
  expect(await locB.contextLine()).toBeUndefined();
  expect(mockB.calls).toEqual(locBPollsBefore);
});
