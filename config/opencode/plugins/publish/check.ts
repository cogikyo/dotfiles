import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schedule } from "effect";
import { isDeepStrictEqual } from "node:util";
import { prepare } from "../guard/push.ts";
import { preflight, stale } from "../guard/release.ts";
import { candidate, type Input, pushBrief } from "./offer.ts";
import type { Entry } from "./pending.ts";
import { offered } from "./saved.ts";

export const check = Effect.fn("publish.check")(function* (input: Input, workspaceID?: string) {
  const local = candidate(input);
  if (workspaceID && (local || input.effects.some(({ type }) => type === "push")))
    return yield* new Tool.Error({ message: "Only a local session can offer a push or a local landing." });
  const pushes = yield* Effect.tryPromise({
    try: (signal) =>
      Promise.all(
        input.effects.map(({ type, target, body }) =>
          type === "push" ? prepare(pushBrief(target, body)!.push, signal) : Promise.resolve(undefined),
        ),
      ),
    catch: (error) => new Tool.Error({ message: `Push not offered: ${(error as Error).message}` }),
  });
  const targets = pushes.flatMap((push) => push?.target ?? []);
  if (new Set(targets).size < targets.length)
    return yield* new Tool.Error({ message: "Push not offered: two effects push to the same branch of one remote." });
  const reason = local && ((yield* stale(local)) ?? (yield* preflight(local)));
  if (reason) return yield* new Tool.Error({ message: reason });
  return { local, pushes };
});

export const unchanged = Effect.fn("publish.unchanged")(function* (entry: Entry) {
  const before = offered(entry);
  if (entry.form || (!entry.restored && !before.some(Boolean))) return true;
  const fresh = yield* check(entry.input, entry.workspaceID).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
    Effect.timeout("1 minute"),
    Effect.option,
  );
  if (Option.isNone(fresh)) return false;
  const { pushes } = fresh.value;
  const now = pushes.map((push) => push ?? null);
  if (!isDeepStrictEqual(now, before)) return false;
  entry.pushes = pushes;
  return true;
});
