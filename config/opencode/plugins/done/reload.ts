import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Cause, Effect, Fiber, Option, Stream } from "effect";
import { isDeepStrictEqual } from "node:util";

type Location = { readonly directory: string; readonly workspaceID?: string };
type Forms = SessionApi<unknown>["form"];
export type Inventory = Effect.Success<ReturnType<Plugin.Context["plugin"]["list"]>>["data"];
export type Detached = Fiber.Fiber<void, unknown> | ReturnType<typeof setTimeout>;

export function sameLocation(a: Location, b: Location) {
  return a === b || (a.directory === b.directory && a.workspaceID === b.workspaceID);
}

export function cancelDetach(entry: { detached?: Detached }) {
  const active = entry.detached;
  if (!active) return;
  entry.detached = undefined;
  if ("interruptUnsafe" in active) active.interruptUnsafe();
  else clearTimeout(active);
}

export function disabled(inventory: Inventory, id: string) {
  return inventory.some(
    (plugin) => plugin.id === id && plugin.state.status === "failed" && plugin.state.ref !== undefined,
  );
}

export const snapshot = (ctx: Plugin.Context) =>
  ctx.plugin.list().pipe(
    Effect.map(({ data }) => data),
    Effect.orDie,
  );

export const tick = (ms: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms);
    timer.unref();
    return Effect.sync(() => clearTimeout(timer));
  });

export const swapped = (ctx: Plugin.Context, before: Inventory) =>
  Effect.gen(function* () {
    while ((yield* snapshot(ctx)) === before) yield* tick(100);
  });

export const shutdown = (ctx: Plugin.Context) =>
  ctx.event.subscribe({ types: ["location.shutdown"] }).pipe(
    Stream.filter(
      (event) => event.type === "location.shutdown" && !!event.location && sameLocation(event.location, ctx.location),
    ),
    Stream.runHead,
    Effect.flatMap((found) => (Option.isSome(found) ? Effect.void : Effect.never)),
    Effect.catch((error) =>
      Effect.logWarning("plugin: shutdown watch failed", { error }).pipe(Effect.andThen(Effect.never)),
    ),
  );

export const formGone = (api: Forms, info: Form.Info) =>
  Effect.gen(function* () {
    while (true) {
      const cached = yield* api.get({ sessionID: info.sessionID, formID: info.id }).pipe(Effect.option);
      if (Option.isNone(cached)) return "missing" as const;
      const { state, ...stored } = cached.value;
      if (!isDeepStrictEqual(info, stored)) return "changed" as const;
      if (state.status === "cancelled") return "cancelled" as const;
      yield* tick(1000);
    }
  });

export function detachFiber<A>(
  entry: { detached?: Detached },
  owned: () => boolean,
  wait: Effect.Effect<A>,
  done: (value: A) => Effect.Effect<void>,
  onError: (cause: Cause.Cause<unknown>) => Effect.Effect<void>,
) {
  return Effect.gen(function* () {
    let settled = false;
    const fiber = yield* Effect.forkDetach(
      wait.pipe(
        Effect.flatMap((value) =>
          Effect.suspend(() => {
            const self = Fiber.getCurrent();
            if (!owned() || (entry.detached !== undefined && entry.detached !== self)) return Effect.void;
            settled = true;
            entry.detached = undefined;
            return done(value);
          }),
        ),
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : onError(cause))),
      ),
      { startImmediately: true, uninterruptible: false },
    );
    if (!settled && owned() && !fiber.pollUnsafe()) entry.detached = fiber;
  });
}
