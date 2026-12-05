import { Plugin } from "@opencode/plugin";
import { anthropicCullynUsage, anthropicPersonalUsage, anthropicUsage } from "./anthropic.ts";
import { cursorUsage } from "./cursor.ts";
import { opencodeGoUsage } from "./opencode-go.ts";
import { openaiUsage } from "./openai.ts";
import { geminiUsage } from "./gemini.ts";
import { colabUsage } from "./colab.ts";
import { end, line, overclocked, readClocks, toggle } from "./overclock.ts";
import { refresh } from "./poll.ts";
import { usageProvider } from "./providers.ts";
import { Schema } from "effect";
import { Definition, Snapshot } from "./rpc.ts";
import { renderUsageStatus } from "./status.ts";
import type { Credentials, ProviderAdapter, StoredCredentials } from "./types.ts";
import { xaiUsage } from "./xai.ts";

const POLL_MS = 60_000;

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

    let latest: Snapshot | undefined;
    let running: Promise<Snapshot> | undefined;
    let clocks = await readClocks();
    let published: Promise<unknown> = Promise.resolve();
    const publish = (rows?: Snapshot["providers"]) => {
      const task = published.then(async () => {
        clocks = await readClocks();
        const providers = rows ?? latest?.providers ?? [];
        const overclock = overclocked(clocks, Date.now());
        latest = Schema.decodeUnknownSync(Snapshot)(JSON.parse(JSON.stringify({ providers, overclock })));
        await rpc.events.emit("updated", latest);
        return latest;
      });
      published = task.catch(() => undefined);
      return task;
    };
    const poll = (providerID?: string) => {
      if (running && !providerID) return running;
      const task = Promise.all(
        adapters.map((adapter) =>
          refresh(adapter, forced(adapter.id, providerID)).catch(() => ({
            id: adapter.id,
            label: adapter.label,
            placeholders: adapter.placeholders,
            windows: [],
            note: "unavailable",
            noteKind: "error" as const,
          })),
        ),
      ).then(publish);
      const clear = () => {
        if (running === task) running = undefined;
      };
      task.then(clear, clear);
      running = task;
      return task;
    };

    const rpc = await ctx.rpc.register(Definition, {
      list: async () => latest ?? poll(),
      refresh: async ({ providerID }) => poll(providerID),
      overclock: async ({ providerID }) => {
        const known = latest ?? (await poll());
        const usage = (snapshot: Snapshot) => snapshot.providers.find(({ id }) => id === providerID);
        const fresh = end(usage(known)?.windows ?? [], Date.now()) ? known : await poll(providerID);
        await toggle(providerID, usage(fresh));
        return publish();
      },
    });

    await ctx.session.hook("context", (event) => {
      const text = line(overclocked(clocks, Date.now()));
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

    const background = () => void poll().catch(() => undefined);
    background();
    const timer = setInterval(background, POLL_MS);
    return () => clearInterval(timer);
  },
});

function forced(id: string, providerID: string | undefined) {
  return providerID !== undefined && (id === providerID || usageProvider(id)?.host === providerID);
}
