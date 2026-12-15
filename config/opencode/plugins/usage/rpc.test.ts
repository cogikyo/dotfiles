import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { cacheDir } from "./cache.ts";
import { usageProviderList } from "./providers.ts";
import { Definition, type Snapshot } from "./rpc.ts";
import { createUsageService } from "./server.ts";
import { HOUR_MS, WEEK_MS, record, str, type ProviderAdapter, type ProviderUsage } from "./types.ts";

const originalCacheHome = process.env.XDG_CACHE_HOME;
const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;
const root = mkdtempSync(path.join(tmpdir(), "usage-rpc-"));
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

function validate<T>(schema: StandardSchemaV1<unknown, T>, value: unknown) {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("expected synchronous schema validation");
  return result;
}

function expectValid<T>(schema: StandardSchemaV1<unknown, T>, value: unknown): T {
  const result = validate(schema, value);
  expect(result.issues).toBeUndefined();
  if (result.issues) throw new Error(result.issues.map((issue) => issue.message).join("; "));
  return result.value;
}

function expectRpcError(value: unknown) {
  const entry = record(value);
  expect(entry).toBeDefined();
  return { type: str(entry?.type), message: str(entry?.message), data: entry?.data };
}

function overridePath(providerID: string) {
  return path.join(cacheDir(), "overclock", `${providerID}.json`);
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
            spec.id === "cursor"
              ? [
                  {
                    label: "C",
                    usedPercent: 12,
                    resetAt: new Date(now + 10 * 24 * HOUR_MS).toISOString(),
                    period: "month",
                  },
                ]
              : spec.id === "colab"
                ? [{ label: "C", usedPercent: 25, units: { balance: 750, rate: 1.5 } }]
                : [
                    {
                      label: "H",
                      usedPercent: 20,
                      resetAt: new Date(now + 2 * HOUR_MS).toISOString(),
                      period: 5 * HOUR_MS,
                    },
                    {
                      label: "W",
                      usedPercent: 40,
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

test("usage.setOverclock is idempotent on repeated set without drifting expiry or rewriting file", async () => {
  const start = Date.now();
  let now = start;
  const emitted: Snapshot[] = [];
  const { adapters, calls } = mockAdapters(start);
  const service = createUsageService(
    adapters,
    async (snapshot) => {
      emitted.push(expectValid(Definition.events.updated.schema, snapshot));
    },
    () => now,
  );

  const initial = expectValid(Definition.methods.list.output, await service.handlers.list({}, callContext()));
  expect(initial.overclock).toEqual([]);
  const viaRpc = expectValid(Definition.methods.status.output, await service.handlers.status({}, callContext()));
  expect(viaRpc.providers).toHaveLength(usageProviderList.length);

  const first = expectValid(
    Definition.methods.setOverclock.output,
    await service.handlers.setOverclock({ providerID: "cursor", on: true }, callContext()),
  );
  const cursorFirst = first.providers.find((p) => p.id === "cursor")?.overclock;
  expect(cursorFirst).toEqual({ on: true, source: "manual", until: new Date(start + WEEK_MS).toISOString() });
  const statAfterFirst = await fs.stat(overridePath("cursor"));
  const callsAfterFirst = calls.cursor;

  now += 15_000;
  const second = expectValid(
    Definition.methods.setOverclock.output,
    await service.handlers.setOverclock({ providerID: "cursor", on: true }, callContext()),
  );
  expect(second.providers.find((p) => p.id === "cursor")?.overclock).toEqual(cursorFirst);
  expect((await fs.stat(overridePath("cursor"))).mtimeMs).toBe(statAfterFirst.mtimeMs);
  expect(calls.cursor).toBe(callsAfterFirst);

  const listed = expectValid(Definition.methods.list.output, await service.handlers.list({}, callContext()));
  expect(listed.overclock).toEqual(["cursor"]);
  expect(await service.contextLine()).toContain("cursor");
  expect(emitted.at(-1)?.overclock).toEqual(["cursor"]);

  const off = expectValid(
    Definition.methods.setOverclock.output,
    await service.handlers.setOverclock({ providerID: "cursor", on: false }, callContext()),
  );
  expect(off.providers.find((p) => p.id === "cursor")?.overclock).toEqual({ on: false, source: "none" });
  expect(await fs.stat(overridePath("cursor")).catch(() => undefined)).toBeUndefined();

  const offAgain = expectValid(
    Definition.methods.setOverclock.output,
    await service.handlers.setOverclock({ providerID: "cursor", on: false }, callContext()),
  );
  expect(offAgain.providers.find((p) => p.id === "cursor")?.overclock).toEqual({ on: false, source: "none" });
});

test("usage.setOverclock removes override when returning to active auto-overclock and preserves refresh", async () => {
  const start = Date.now();
  const expiry = new Date(start + 2 * 24 * HOUR_MS).toISOString();
  const wReset = new Date(start + 4 * 24 * HOUR_MS).toISOString();
  const { adapters } = mockAdapters(start, {
    openai: async () => ({
      id: "openai",
      label: "OpenAI",
      windows: [{ label: "W", usedPercent: 30, resetAt: wReset, period: WEEK_MS }],
      resets: { held: [{ kind: "full", count: 1, expiresAt: expiry }], fetchedAt: start },
    }),
  });
  const service = createUsageService(
    adapters,
    async () => undefined,
    () => start + 1_000,
  );
  const refreshed = expectValid(
    Definition.methods.refresh.output,
    await service.handlers.refresh({ providerID: "openai" }, callContext()),
  );
  expect(refreshed.overclock).toEqual(["openai"]);

  const off = expectValid(
    Definition.methods.setOverclock.output,
    await service.handlers.setOverclock({ providerID: "openai", on: false }, callContext()),
  );
  expect(off.providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: false,
    source: "manual",
    until: wReset,
    auto: { kind: "full", count: 1, expiresAt: expiry },
  });

  const backOn = expectValid(
    Definition.methods.setOverclock.output,
    await service.handlers.setOverclock({ providerID: "openai", on: true }, callContext()),
  );
  expect(backOn.providers.find((p) => p.id === "openai")?.overclock).toEqual({
    on: true,
    source: "auto",
    auto: { kind: "full", count: 1, expiresAt: expiry },
  });
  expect(await fs.stat(overridePath("openai")).catch(() => undefined)).toBeUndefined();
});

test("usage.setOverclock rejects unsupported targets and invalid inputs without polling or writing", async () => {
  const start = Date.now();
  const { adapters, calls } = mockAdapters(start);
  const emitted: Snapshot[] = [];
  const service = createUsageService(
    adapters,
    async (snapshot) => {
      emitted.push(snapshot);
    },
    () => start,
  );

  const colabErr = expectRpcError(
    await service.handlers.setOverclock({ providerID: "colab", on: true }, callContext()),
  );
  expect(colabErr.type).toBe("unsupported_target");
  expect(colabErr.message).toBe("usage: no overclock for colab");
  expectValid(Definition.methods.setOverclock.errors.unsupported_target, colabErr.data);

  const bogusErr = expectRpcError(
    await service.handlers.setOverclock({ providerID: "not-a-provider", on: false }, callContext()),
  );
  expect(bogusErr.type).toBe("unsupported_target");

  expect(Object.values(calls).every((count) => count === 0)).toBe(true);
  expect(emitted).toEqual([]);
  expect(await fs.stat(overridePath("colab")).catch(() => undefined)).toBeUndefined();

  expect(validate(Definition.methods.setOverclock.input, { providerID: "", on: true }).issues).toBeDefined();
  expect(
    validate(Definition.methods.setOverclock.input, { providerID: "a".repeat(65), on: true }).issues,
  ).toBeDefined();
  expect(validate(Definition.methods.setOverclock.input, { providerID: "openai" }).issues).toBeDefined();

  const rejected = await service.handlers.overclock({ providerID: "colab" }, callContext()).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(rejected).toBeInstanceOf(Error);
  expect(rejected instanceof Error ? rejected.message : "").toBe("usage: no overclock for colab");
});

test("usage.setOverclock serializes concurrent desktop overclock flips", async () => {
  const start = Date.now();
  let releaseSlowLoad!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlowLoad = resolve;
  });
  let openaiLoads = 0;
  const wReset = new Date(start + 3 * 24 * HOUR_MS).toISOString();
  const { adapters } = mockAdapters(start, {
    openai: async () => {
      openaiLoads += 1;
      if (openaiLoads === 1) {
        return {
          id: "openai",
          label: "OpenAI",
          windows: [{ label: "W", usedPercent: 50, resetAt: new Date(start - 1_000).toISOString(), period: WEEK_MS }],
        };
      }
      await slowGate;
      return {
        id: "openai",
        label: "OpenAI",
        windows: [{ label: "W", usedPercent: 10, resetAt: wReset, period: WEEK_MS }],
      };
    },
  });
  const emitted: Snapshot[] = [];
  const service = createUsageService(
    adapters,
    async (snapshot) => {
      emitted.push(snapshot);
    },
    () => start + 1_000,
  );
  await service.handlers.list({}, callContext());

  const flipPromise = service.handlers.overclock({ providerID: "openai" }, callContext());
  const setOffPromise = service.handlers.setOverclock({ providerID: "openai", on: false }, callContext());
  const setOnPromise = service.handlers.setOverclock({ providerID: "openai", on: true }, callContext());

  releaseSlowLoad();
  const [flipped, turnedOff, turnedOn] = await Promise.all([flipPromise, setOffPromise, setOnPromise]);

  expectValid(Definition.methods.overclock.output, flipped);
  expectValid(Definition.methods.setOverclock.output, turnedOff);
  expect(
    expectValid(Definition.methods.setOverclock.output, turnedOn).providers.find((p) => p.id === "openai")?.overclock,
  ).toEqual({ on: true, source: "manual", until: wReset });

  const finalList = expectValid(Definition.methods.list.output, await service.handlers.list({}, callContext()));
  expect(finalList.overclock).toEqual(["openai"]);
  expect(emitted.at(-1)?.overclock).toEqual(["openai"]);
  expect(openaiLoads).toBe(2);
});
