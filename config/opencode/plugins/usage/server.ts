import { Plugin } from "@opencode/plugin";
import type { ModelInfo } from "@opencode/client/promise";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { located } from "../mail/store.ts";
import { report } from "../openai/pool.ts";
import { models as labPicks } from "../sessions/model.ts";
import { notices } from "../sessions/notices.ts";
import { readStats } from "../sessions/stats.ts";
import { anthropicCullynUsage, anthropicPersonalUsage, anthropicUsage } from "./anthropic.ts";
import { cursorUsage } from "./cursor.ts";
import { readFree, seedFree, watchFree } from "./free.ts";
import { routingNotices } from "./guidance.ts";
import { opencodeGoUsage } from "./opencode-go.ts";
import { openaiUsage } from "./openai.ts";
import { agyUsage } from "./agy.ts";
import { colabUsage } from "./colab.ts";
import { isTarget, line, overclocked, setOverclock, toggle } from "./overclock.ts";
import { refresh } from "./poll.ts";
import { usageProvider } from "./providers.ts";
import { Effect, Fiber, Schema } from "effect";
import { Activity, Definition, FreeRoute, MAX_FREE_ROUTES, Snapshot } from "./rpc.ts";
import { freeRows, ROUTES } from "./routes.ts";
import { type ListPicks, setRouting } from "./routing.ts";
import { readUsageStatus, renderUsageStatus } from "./status.ts";
import type { Credentials, ProviderAdapter } from "./types.ts";
import { xaiUsage } from "./xai.ts";

const POLL_MS = 60_000;
const ACTIVITY_MS = 2 * 60_000;
const ACTIVITY_TIMEOUT_MS = 8_000;
type Source = ProviderAdapter | (() => Promise<ProviderAdapter[]>);

const decodeActivity = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Activity, Schema.Struct({ error: Schema.String })])),
);
type Tally = { at: number; value?: Activity; read?: Promise<boolean> };
const shared = Symbol.for("opencode.usage.activity");
const host: typeof globalThis & { [shared]?: Tally } = globalThis;
const tally: Tally = (host[shared] ??= { at: 0 });

function refreshActivity(store: string, signal: AbortSignal, now = Date.now()) {
  if (tally.read) return tally.read;
  if (now - tally.at < ACTIVITY_MS) return Promise.resolve(false);
  tally.at = now;
  const job = { name: "free activity", url: new URL("./free.ts", import.meta.url).href, timeout: ACTIVITY_TIMEOUT_MS };
  tally.read = readStats<Activity>(store, signal, { ...job, decode: decodeActivity })
    .then((value) => {
      tally.value = value;
      return true;
    })
    .finally(() => {
      tally.read = undefined;
    });
  return tally.read;
}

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

export function createUsageService(
  sources: readonly Source[],
  emit: (snapshot: Snapshot) => Promise<void>,
  now = () => Date.now(),
  activity = (): Activity | undefined => undefined,
  models = async (): Promise<readonly ModelInfo[]> => [],
  picks: ListPicks = async () => [],
) {
  let latest: Snapshot | undefined;
  let running: Promise<Snapshot> | undefined;
  const enqueuePublish = createQueue();

  const publish = (rows?: Snapshot["providers"]) =>
    enqueuePublish(async () => {
      const providers = rows ?? latest?.providers ?? [];
      const overclock = await overclocked(now());
      const free = await readFree(now());
      latest = Schema.decodeUnknownSync(Snapshot)(
        JSON.parse(JSON.stringify({ providers, overclock, free, activity: activity() })),
      );
      await emit(latest);
      return latest;
    });

  const poll = (providerID?: string) => {
    if (running && !providerID) return running;
    const read = (adapter: ProviderAdapter) =>
      refresh(adapter, forced(adapter.id, providerID)).catch(() => unavailable(adapter));
    const task = Promise.all(
      sources.map(async (source) =>
        typeof source === "function" ? Promise.all((await source()).map(read)) : read(source),
      ),
    ).then((rows) => publish(rows.flat()));
    const clear = () => {
      if (running === task) running = undefined;
    };
    task.then(clear, clear);
    running = task;
    return task;
  };

  const republish = async () => {
    if (!latest) await poll();
    return publish();
  };

  const list = async () =>
    latest
      ? { ...latest, overclock: await overclocked(now()), free: await readFree(now()), activity: activity() }
      : poll();
  const handlers: RpcHandlers<typeof Definition> = {
    list,
    refresh: async ({ providerID }) => poll(providerID),
    overclock: async ({ providerID }) => {
      await toggle(providerID, now);
      return republish();
    },
    status: async () => readUsageStatus(now()),
    setRouting: async (input, context) => {
      const result = await setRouting(input, picks, now);
      return typeof result === "string" ? context.error(result, `usage: ${result}`, {}) : result;
    },
    free: async () => {
      const at = now();
      const tallied = activity();
      const iso = (ms: number) => new Date(ms).toISOString();
      const rows = freeRows((await readFree(at)) ?? {}, await models(), tallied, at);
      return {
        observedAt: iso(at),
        ...(tallied ? { activityAt: iso(tallied.at) } : {}),
        routes: rows
          .map(({ providerID, modelID, alias, eligible, resetAt, bins }) => ({
            providerID,
            modelID,
            alias,
            route: ROUTES.get(providerID) ?? providerID,
            eligible,
            ...(resetAt !== undefined ? { resetAt: iso(resetAt) } : {}),
            ...(bins ? { bins } : {}),
          }))
          .filter(Schema.is(FreeRoute))
          .slice(0, MAX_FREE_ROUTES),
      };
    },
    setOverclock: async ({ providerID, on }, context) => {
      if (!isTarget(providerID)) {
        return context.error("unsupported_target", `usage: no overclock for ${providerID}`, { providerID });
      }
      await setOverclock(providerID, on, now);
      await republish();
      return readUsageStatus(now());
    },
  };

  return {
    poll,
    freeChanged: () =>
      enqueuePublish(async () => {
        if (latest) await emit(await list());
      }),
    contextLine: async () => line(await overclocked(now())),
    handlers,
  };
}

const off = "Overclock is off for all providers.";

function overclockNotice(text: string | undefined) {
  return [
    "<system-update>",
    "Automatic overclock update, not a user message. It replaces all earlier overclock instructions.",
    text ?? off,
    "</system-update>",
  ].join("\n");
}

export default Plugin.define({
  id: "usage",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("usage: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const fail = (error: unknown) => log(Effect.logError("usage: free history failed", { error: String(error) }));
    const credentials: Credentials = async (integrationID) => {
      const connection = await ctx.integration.connection.active(integrationID);
      if (!connection) return undefined;
      return ctx.integration.connection.resolve(connection);
    };
    const sources: Source[] = [
      () => openaiUsage(ctx.integration, report),
      anthropicUsage,
      anthropicPersonalUsage,
      anthropicCullynUsage,
      agyUsage,
      colabUsage,
      xaiUsage,
      cursorUsage,
      opencodeGoUsage(credentials),
    ];

    await seedFree().catch(fail);

    let emit: ((snapshot: Snapshot) => Promise<void>) | undefined;
    const service = createUsageService(
      sources,
      async (snapshot) => emit?.(snapshot),
      undefined,
      () => tally.value,
      async () => (await ctx.model.list({ types: ["chat"] })).data,
      () => labPicks(ctx),
    );
    const rpc = await ctx.rpc.register(Definition, service.handlers);
    emit = (snapshot) => rpc.events.emit("updated", snapshot);

    const noticeError = (error: unknown) =>
      log(Effect.logError("usage: overclock notice failed", { error: String(error) }));
    const posted = notices(ctx.storage, noticeError, overclockNotice);
    const routingError = () => log(Effect.logError("usage: routing notice failed"));
    const routing = routingNotices(ctx.storage, routingError);
    await ctx.session.hook("context", async (event) => {
      const text = await service.contextLine();
      const shown = await posted.place(event, text);
      if (shown && event.model.providerID === "agy") event.system.push({ type: "text", text: text ?? off });
      await routing.place(event);
    });

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "usage_status",
        description:
          "Read the local usage-sidebar cache and report the current Dashboard routing note, per-provider remaining headroom, freshness, reset timing, burn-rate projection to reset, overclock state, and the observed DeepSeek Free and SubQ cooldowns before launch. Stale or unknown values are never presented as current capacity.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => ({ content: await renderUsageStatus() }),
      }),
    );

    const store = located(ctx.app.channel);
    const controller = new AbortController();
    void posted.sweep(store).catch(noticeError);
    void routing.sweep(store).catch(routingError);
    const deleted = async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal }))
        await Promise.all([posted.forget(event.data.sessionID), routing.forget(event.data.sessionID)]);
    };
    void deleted().catch((error: unknown) => {
      if (!controller.signal.aborted) noticeError(error);
    });
    const background = () => {
      void service.poll().catch(() => undefined);
      void refreshActivity(store, controller.signal)
        .then((fresh) => (fresh ? service.freeChanged() : undefined))
        .catch((error: unknown) => log(Effect.logError("usage: free activity failed", { error: String(error) })));
    };
    void watchFree(ctx, controller.signal, service.freeChanged, fail).catch((error: unknown) => {
      if (!controller.signal.aborted) fail(error);
    });
    background();
    const timer = setInterval(background, POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  },
});

function forced(id: string, providerID: string | undefined) {
  return providerID !== undefined && (id === providerID || usageProvider(id)?.host === providerID);
}
