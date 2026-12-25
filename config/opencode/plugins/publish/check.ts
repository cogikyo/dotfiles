import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schedule } from "effect";
import { isDeepStrictEqual } from "node:util";
import { prepare } from "../guard/push.ts";
import { preflight, stale } from "../guard/release.ts";
import { type Item, oversized } from "./item.ts";
import { candidate, pushBrief, type Effect as Action, type Input } from "./offer.ts";
import type { Entry } from "./pending.ts";
import { found, prepare as preview } from "./post.ts";
import { sensitive } from "./sensitive.ts";
import type { Row } from "./set.ts";

export type Offered = Omit<Row, "state" | "go">;

async function offered(effect: Action, index: number, signal: AbortSignal): Promise<Offered> {
  const id = `i${index + 1}`;
  if (effect.type === "post") {
    const { account, revision, target, body } = await preview(effect);
    const sent = { account, ...(revision && { revision }) };
    const twin = effect.operation.endsWith(".edit") ? undefined : await found(effect, sent);
    if (twin) throw new Error(`${id} is already posted: ${twin}`);
    return { item: { id, kind: "post", target, body, ask: true }, effect, ...sent };
  }
  const { type: kind, target, body } = effect;
  if (kind === "deploy") return { item: { id, kind, target, body, ask: false }, effect };
  const { push: named } = pushBrief(target, body)!;
  const push = await prepare(named, signal);
  const ask = named.force || (await sensitive(push.dir, push.endpoint));
  const item: Item = { id, kind, target: `${push.endpoint} ${push.ref}`, body, ask };
  return { item, effect, push };
}

export const check = Effect.fn("publish.check")(function* (input: Input, workspaceID?: string) {
  const local = candidate(input);
  if (workspaceID && (local || input.effects.some(({ type }) => type === "push")))
    return yield* new Tool.Error({ message: "Only a local session can offer a push or a local landing." });
  const rows = yield* Effect.tryPromise({
    try: (signal) => Promise.all(input.effects.map((effect, index) => offered(effect, index, signal))),
    catch: (error) => new Tool.Error({ message: `Not offered: ${(error as Error).message}` }),
  });
  const large = oversized(rows.map(({ item }) => item));
  if (large) return yield* new Tool.Error({ message: `Not offered: ${large}` });
  const targets = rows.flatMap(({ push }) => push?.target ?? []);
  if (new Set(targets).size < targets.length)
    return yield* new Tool.Error({ message: "Not offered: two effects push to the same branch of one remote." });
  const reason = local && ((yield* stale(local)) ?? (yield* preflight(local)));
  if (reason) return yield* new Tool.Error({ message: reason });
  return { local, rows };
});

export const unchanged = Effect.fn("publish.unchanged")(function* (entry: Entry) {
  if (entry.form || (!entry.restored && entry.rows.every(({ item }) => item.kind === "deploy"))) return true;
  const fresh = yield* check(entry.input, entry.workspaceID).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
    Effect.timeout("1 minute"),
    Effect.option,
  );
  return Option.getOrUndefined(Option.map(fresh, ({ rows }) => isDeepStrictEqual(rows, entry.rows)));
});
