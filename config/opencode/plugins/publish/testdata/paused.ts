import { onTestFinished } from "bun:test";
import { DateTime, Effect } from "effect";
import { candidates } from "../../guard/release.ts";
import { destination } from "../offer.ts";
import { release, type Run } from "../pending.ts";
import { local, type Rebase } from "../rebase.ts";
import { type Row, type Ship, ships, shipping } from "../set.ts";
import { fixture, host } from "./session.ts";

export function landing(base: string, tip: string): Row {
  const body = `master ${base}\ntopic ${tip}\nPackage: Branch\nLand this\n\nSteps:\n- Land\n\nRisks: none known\n\nDetails:\ntopic`;
  const effect = { type: "deploy", target: destination, body } as const;
  return { effect, item: { id: "i1", kind: "deploy", target: destination, body, ask: false }, state: "waiting" };
}

export function setup() {
  const h = fixture();
  const { entry, sessionID: root } = h;
  const { run: live, notices, emit } = host(entry);
  const run: Run = live;
  release(entry);
  const metadata: Record<string, unknown> = {};
  const session = { id: root, time: { busy: DateTime.nowUnsafe() }, metadata, location: run.ctx.location };
  const delivered: { text: string; resume?: boolean }[] = [];
  let pending = Promise.withResolvers<void>();
  const nextNotice = () => pending.promise;
  const prompts: string[] = [];
  const generate = ({ prompt }: { prompt: string }) => {
    prompts.push(prompt);
    return Effect.succeed({
      text: JSON.stringify({ verdict: "mechanical", summary: "Adapted name", reason: "Rename only" }),
    });
  };
  Object.assign(run.ctx, {
    experimental: { generate: { text: generate } },
    session: {
      get: () => Effect.succeed(session),
      synthetic: (note: { text: string; resume?: boolean }) =>
        Effect.sync(() => {
          notices.push(note.text);
          delivered.push(note);
          pending.resolve();
          pending = Promise.withResolvers<void>();
        }),
    },
  });
  const states: string[] = [];
  const sets = ships(run.ctx, {
    file: run.file,
    landing: (_, _at, state) => Effect.sync(() => void states.push(state)),
    changed: Effect.void,
    retire: () => Effect.void,
    spend: () => Effect.succeed(undefined),
  });
  run.ships = sets;
  const read = async () => (await Effect.runPromise(sets.read(root)))!;
  const save = (ship: Ship) => Effect.runPromise(sets.save(ship));
  const start = async (rows: Row[]) => {
    const held = local(rows[0]);
    if (held) candidates.set(root, held);
    await save({ ...sets.create({ root, callID: entry.context.id, since: 1 }, []), rows });
    await Effect.runPromise(sets.drive(root));
    return read();
  };
  const submit = (tip: string, summary = "Updated the import") =>
    Effect.runPromise(sets.rebase(h.context, { item: "i1", tip, summary }, run));
  onTestFinished(async () => {
    if (shipping(root)) await Effect.runPromise(sets.abandon(root));
    candidates.delete(root);
  });
  return {
    ...h,
    run,
    root,
    sets,
    metadata,
    states,
    notices,
    delivered,
    prompts,
    emit,
    read,
    save,
    start,
    submit,
    nextNotice,
  };
}

export async function paused(fields: Partial<Rebase> = {}) {
  const h = setup();
  const original = { base: "a".repeat(40), tip: "b".repeat(40), branch: "topic" };
  const rebase: Rebase = {
    original,
    phase: "paused",
    onto: "c".repeat(40),
    attempts: 0,
    maxAttempts: 3,
    markdownOnly: false,
    pausedAt: Date.now(),
    expiresAt: Date.now() + 1_800_000,
    reason: "Conflict",
    ...fields,
  };
  const ship = await h.start([{ ...landing(original.base, original.tip), state: "started", rebase }]);
  return { ...h, ship, rebase };
}
