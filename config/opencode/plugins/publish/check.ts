import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schedule } from "effect";
import { isDeepStrictEqual } from "node:util";
import { expand } from "../guard/paths.ts";
import { dotfiles } from "../guard/policy.ts";
import { prepare, type Prepared } from "../guard/push.ts";
import { env, preflight, stale } from "../guard/release.ts";
import { cogikyo, scope } from "./follow.ts";
import { type Item, oversized } from "./item.ts";
import { candidate, followStep, pushBrief, type Effect as Action, type Input } from "./offer.ts";
import type { Entry } from "./pending.ts";
import { found, prepare as preview } from "./post.ts";
import { sensitive } from "./sensitive.ts";
import type { Row } from "./set.ts";

export type Offered = Omit<Row, "state" | "go">;

export async function privacy(
  signal: AbortSignal,
  { dir, remote, endpoint, ref, commit, old }: Omit<Prepared, "target">,
) {
  const hook = Bun.spawn([expand("~/.config/git/hooks/pre-push"), remote, endpoint], {
    cwd: dir,
    env,
    signal,
    timeout: 60_000,
    stdin: new Blob([`${ref} ${commit} ${ref} ${old ?? "0".repeat(40)}\n`]),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, error] = await Promise.all([hook.exited, new Response(hook.stderr).text()]);
  if (code !== 0) throw new Error(error.trim() || `The dotfiles privacy check failed for ${commit}.`);
}

async function offered(effect: Action, index: number, signal: AbortSignal, initial: boolean): Promise<Offered> {
  const id = `i${index + 1}`;
  if (effect.type === "post") {
    const { account, revision, target, body } = await preview(effect);
    const sent = { account, ...(revision && { revision }) };
    const twin = effect.operation.endsWith(".edit") ? undefined : await found(effect, sent);
    if (twin) throw new Error(`${id} is already posted: ${twin}`);
    return { item: { id, kind: "post", target, body, ask: true }, effect, ...sent };
  }
  const { type: kind, target, body } = effect;
  if (kind === "deploy" || kind === "buy") return { item: { id, kind, target, body, ask: kind === "buy" }, effect };
  const { push: named } = pushBrief(target, body)!;
  const push = await prepare(named, signal);
  if (initial && dotfiles.test(push.endpoint)) await privacy(signal, push);
  const ask = named.force || (await sensitive(push.dir, push.endpoint));
  const item: Item = { id, kind, target: `${push.endpoint} ${push.ref}`, body, ask };
  return { item, effect, push };
}

function tied(later: Offered[], commit: string) {
  return later.some(({ effect, item }) =>
    [item.target, item.body, ...Object.values(effect)].some(
      (value) =>
        typeof value === "string" &&
        value.match(/\b[a-f0-9]{7,}\b/giu)?.some((word) => commit.startsWith(word.toLowerCase())),
    ),
  );
}

async function following(signal: AbortSignal, rows: Offered[], previous?: readonly Offered[]) {
  for (const [index, { item, push }] of rows.entries()) {
    if (!push) continue;
    const saved = previous?.[index]?.push?.base;
    if (previous && !saved) continue;
    const eligible = push.target === cogikyo && !push.old && !tied(rows.slice(index + 1), push.commit);
    const base = eligible ? await scope(signal, push, saved) : undefined;
    if (!previous) {
      const problem = followStep(pushBrief(item.target, item.body)!.steps, !!base);
      if (problem) throw new Error(`${item.id}: ${problem}`);
    }
    if (base) rows[index] = { ...rows[index], push: { ...push, base } };
  }
  return rows;
}

export const check = Effect.fn("publish.check")(function* (
  input: Input,
  workspaceID?: string,
  previous?: readonly Offered[],
) {
  const local = candidate(input);
  if (workspaceID && (local || input.effects.some(({ type }) => type === "push")))
    return yield* new Tool.Error({ message: "Only a local session can offer a push or a local landing." });
  const rows = yield* Effect.tryPromise({
    try: async (signal) => {
      const items = await Promise.all(input.effects.map((effect, index) => offered(effect, index, signal, !previous)));
      return following(signal, items, previous);
    },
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
  const fresh = yield* check(entry.input, entry.workspaceID, entry.rows).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
    Effect.timeout("1 minute"),
    Effect.option,
  );
  return Option.getOrUndefined(Option.map(fresh, ({ rows }) => isDeepStrictEqual(rows, entry.rows)));
});
