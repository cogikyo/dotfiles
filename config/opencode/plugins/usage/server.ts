import { Plugin } from "@opencode/plugin";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { anthropicCullynUsage, anthropicPersonalUsage, anthropicUsage } from "./anthropic.ts";
import { readProviderCache } from "./cache.ts";
import { cursorUsage } from "./cursor.ts";
import { opencodeGoUsage } from "./opencode-go.ts";
import { openaiUsage } from "./openai.ts";
import { geminiUsage } from "./gemini.ts";
import { colabUsage } from "./colab.ts";
import { end, isTarget, line, overclocked, readClocks, setOverclock, toggle } from "./overclock.ts";
import { refresh } from "./poll.ts";
import { usageProvider } from "./providers.ts";
import { Schema } from "effect";
import { Definition, Snapshot } from "./rpc.ts";
import { readUsageStatus, renderUsageStatus } from "./status.ts";
import type { Credentials, ProviderAdapter, StoredCredentials } from "./types.ts";
import { xaiUsage } from "./xai.ts";

const POLL_MS = 60_000;

function createQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const task = tail.then(run);
    tail = task.catch(() => undefined);
    return task;
  };
}

function unavailable(adapter: ProviderAdapter) {
  return {
    id: adapter.id,
    label: adapter.label,
    placeholders: adapter.placeholders,
    windows: [],
    note: "unavailable",
    noteKind: "error" as const,
  };
}

function findProvider(snapshot: Snapshot, providerID: string) {
  return snapshot.providers.find(({ id }) => id === providerID);
}

export function createUsageService(
  adapters: readonly ProviderAdapter[],
  emit: (snapshot: Snapshot) => Promise<void>,
  now = () => Date.now(),
) {
  let latest: Snapshot | undefined;
  let running: Promise<Snapshot> | undefined;
  const enqueuePublish = createQueue();

  const publish = (rows?: Snapshot["providers"]) =>
    enqueuePublish(async () => {
      const providers = rows ?? latest?.providers ?? [];
      const overclock = overclocked(await readClocks(now()), now());
      latest = Schema.decodeUnknownSync(Snapshot)(JSON.parse(JSON.stringify({ providers, overclock })));
      await emit(latest);
      return latest;
    });

  const poll = (providerID?: string) => {
    if (running && !providerID) return running;
    const task = Promise.all(
      adapters.map((adapter) => refresh(adapter, forced(adapter.id, providerID)).catch(() => unavailable(adapter))),
    ).then(publish);
    const clear = () => {
      if (running === task) running = undefined;
    };
    task.then(clear, clear);
    running = task;
    return task;
  };

  const resolveUsage = async (providerID: string) => {
    const known = latest ?? (await poll());
    const current = (await readProviderCache(providerID)).usage ?? findProvider(known, providerID);
    if (end(current?.windows ?? [], now())) return current;
    const fresh = await poll(providerID);
    return (await readProviderCache(providerID)).usage ?? findProvider(fresh, providerID);
  };

  const handlers: RpcHandlers<typeof Definition> = {
    list: async () => latest ?? poll(),
    refresh: async ({ providerID }) => poll(providerID),
    overclock: async ({ providerID }) => {
      if (!isTarget(providerID)) throw new Error(`usage: no overclock for ${providerID}`);
      await toggle(providerID, () => resolveUsage(providerID), now);
      return publish();
    },
    status: async () => readUsageStatus(now()),
    setOverclock: async ({ providerID, on }, context) => {
      if (!isTarget(providerID)) {
        return context.error("unsupported_target", `usage: no overclock for ${providerID}`, { providerID });
      }
      await setOverclock(providerID, on, () => resolveUsage(providerID), now);
      await publish();
      return readUsageStatus(now());
    },
  };

  return {
    poll,
    contextLine: async () => line(overclocked(await readClocks(now()), now())),
    handlers,
  };
}

export default Plugin.define({
  id: "usage",
  async setup(ctx) {
    const credentials: Credentials = async (integrationID) => {
      const connection = await ctx.integration.connection.active(integrationID);
      if (!connection) return undefined;
      return ctx.integration.connection.resolve(connection);
    };
    const stored: StoredCredentials = async function* (integrationID) {
      const { data } = await ctx.integration.get({ integrationID });
      const failures: unknown[] = [];
      // Connections lack methodID; resolve one at a time so a Codex match leaves the remaining credentials untouched.
      for (const connection of data.connections) {
        const credential = await ctx.integration.connection.resolve(connection).catch((error: unknown) => {
          failures.push(error);
          return undefined;
        });
        if (credential) yield credential;
      }
      if (failures.length > 0) throw new AggregateError(failures);
    };
    const adapters: ProviderAdapter[] = [
      openaiUsage(stored),
      anthropicUsage,
      anthropicPersonalUsage,
      anthropicCullynUsage,
      geminiUsage,
      colabUsage,
      xaiUsage,
      cursorUsage,
      opencodeGoUsage(credentials),
    ];

    let emit: ((snapshot: Snapshot) => Promise<void>) | undefined;
    const service = createUsageService(adapters, async (snapshot) => emit?.(snapshot));
    const rpc = await ctx.rpc.register(Definition, service.handlers);
    emit = (snapshot) => rpc.events.emit("updated", snapshot);

    await ctx.session.hook("context", async (event) => {
      const text = await service.contextLine();
      if (text) event.system.push({ type: "text", text });
    });

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "usage_status",
        description:
          "Read the local usage-sidebar cache and report per-provider remaining headroom, freshness, reset timing, burn-rate projection to reset, and overclock state. Fast cache read; stale or unknown values are never presented as current capacity.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => ({ content: await renderUsageStatus() }),
      }),
    );

    const background = () => void service.poll().catch(() => undefined);
    background();
    const timer = setInterval(background, POLL_MS);
    return () => clearInterval(timer);
  },
});

function forced(id: string, providerID: string | undefined) {
  return providerID !== undefined && (id === providerID || usageProvider(id)?.host === providerID);
}
