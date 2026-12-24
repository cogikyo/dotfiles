import { homedir } from "node:os";
import { Plugin, Provider } from "@opencode/plugin";
import { Effect, Fiber } from "effect";
import { binary } from "./cli.ts";
import { finish, settling } from "./finish.ts";
import { holds, type Owner } from "./gate.ts";
import { flatten, hosted } from "./history.ts";
import { Agy } from "./model.ts";
import { unconfirmed } from "./session.ts";
import { catalog } from "./tools.ts";
import { clearFocus, turns } from "./turn.ts";

const id = Provider.ID.make("agy");
const legacyID = "gemini";
const STEPS = Symbol.for("opencode.agy.steps");
const rowDeadline = 5_000;
const planTries = 4;

type Waiter = (message: string | undefined) => void;

const watched = [
  "session.step.started",
  "session.tool.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
] as const;

// A cached model keeps the plugin copy that built it across reloads, so every copy feeds one registry.
function waiters() {
  const host = globalThis as typeof globalThis & { [STEPS]?: Map<string, Waiter> };
  return (host[STEPS] ??= new Map());
}

export function step(session: string, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const waiting = waiters();
  waiting.get(session)?.(undefined);
  return new Promise((resolve) => {
    const end = () => settle(undefined);
    const settle: Waiter = (message) => {
      if (waiting.get(session) === settle) waiting.delete(session);
      signal.removeEventListener("abort", end);
      resolve(message);
    };
    waiting.set(session, settle);
    signal.addEventListener("abort", end, { once: true });
  });
}

export function started(session: string, message: string) {
  waiters().get(session)?.(message);
}

export default Plugin.define({
  id,
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("agy: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const controller = new AbortController();
    (async () => {
      for await (const event of ctx.event.subscribe({ types: watched, signal: controller.signal })) {
        if (event.type === "session.step.started") started(event.data.sessionID, event.data.assistantMessageID);
        else if (event.type === "session.tool.failed")
          started(`${event.data.sessionID} ${event.data.id}`, event.data.assistantMessageID);
        else {
          clearFocus(event.data.sessionID);
          turns()
            .get(event.data.sessionID)
            ?.cancel()
            .catch((error: unknown) => log(Effect.logError("agy: turn cancel failed", { error: String(error) })));
        }
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) log(Effect.logError("agy: step watch failed", { error: String(error) }));
    });
    const seen = new Map<string, number>();
    const locate = async (owner: string | undefined, agent: string | undefined): Promise<Owner> => {
      const session =
        owner === undefined ? undefined : await ctx.session.get({ sessionID: owner }).catch(() => undefined);
      return { session: session && owner, agent, directory: session?.location.directory ?? homedir() };
    };
    await ctx.session.hook(
      "model.request",
      (event) => {
        event.headers["x-opencode-agent"] = event.agent;
        event.headers["x-opencode-kind"] = event.kind;
      },
      { providerID: id },
    );
    await ctx.session.hook(
      "retry",
      (event) => {
        if (event.error.message === unconfirmed && event.attempt > planTries) event.decision = { retry: false };
      },
      { providerID: id },
    );
    await Promise.all(
      (["context", "compaction", "generate"] as const).map((kind) =>
        ctx.session.hook(kind, async (event) => {
          if (event.model.providerID === id || !event.messages.some(hosted)) return;
          const stored = await ctx.session.context({ sessionID: event.sessionID });
          const agy = new Set(
            stored.flatMap((message) =>
              message.type === "assistant" && (message.model.providerID === id || message.model.providerID === legacyID)
                ? [message.id]
                : [],
            ),
          );
          event.messages = flatten(event.messages, agy);
        }),
      ),
    );
    await ctx.permission.hook("evaluate", async (event) => {
      const settle = settling(event);
      if (settle) {
        event.effect = await settle(event);
        return;
      }
      const reason = event.source && holds.get(`${event.sessionID} ${event.source.messageID} ${event.source.id}`);
      if (event.action !== "shell" || !reason || event.effect !== "allow") return;
      event.effect = "ask";
      event.message = reason;
    });
    await ctx.provider.transform((editor) =>
      editor.add({
        info: { id, name: "Antigravity", activation: "auto", package: "aisdk:@cogikyo/agy" },
        models: [],
      }),
    );
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        const command = typeof event.options.command === "string" ? event.options.command : binary;
        event.sdk = {
          languageModel: (model: string) =>
            new Agy(model, {
              command,
              permission: ctx.permission,
              locate,
              catalog: (owner, offered, described) => catalog(ctx, owner, offered, described),
              step,
              seen,
              finish: (call, conversation, signal) =>
                finish(ctx, call, conversation, signal).catch((error: unknown) => {
                  log(
                    Effect.logWarning("agy: finishing a file call failed", { path: call.path, error: String(error) }),
                  );
                  return "";
                }),
              interrupt: async (session, call, signal) => {
                await step(`${session} ${call}`, AbortSignal.any([signal, AbortSignal.timeout(rowDeadline)]));
                if (!signal.aborted) await ctx.session.interrupt({ sessionID: session });
              },
            }),
        };
      },
      { providerID: id },
    );
    return () => controller.abort();
  },
});
