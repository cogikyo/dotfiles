import type { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { Cause, Effect, Option, Schema, Semaphore } from "effect";
import { ineligible } from "../done/state.ts";
import { landed, send as push } from "../guard/push.ts";
import { candidates, inspect, land } from "../guard/release.ts";
import { Item } from "./item.ts";
import { candidate, Effect as Action, headers, name, type Decision, type Report } from "./offer.ts";
import { confirm, fresh, send as post } from "./post.ts";
import { type Progress, Stage } from "./rpc.ts";
import { foreign, Owner, self } from "./owner.ts";

export const Pushed = Schema.Struct({
  target: Schema.String,
  dir: Schema.String,
  remote: Schema.String,
  endpoint: Schema.String,
  ref: Schema.String,
  commit: Schema.String,
  old: Schema.optionalKey(Schema.String),
});

export const Row = Schema.Struct({
  item: Item,
  effect: Action,
  push: Schema.optionalKey(Pushed),
  account: Schema.optionalKey(Schema.String),
  go: Schema.optionalKey(Schema.String),
  state: Stage,
  reported: Schema.optionalKey(Schema.Boolean),
  note: Schema.optionalKey(Schema.String),
});
export type Row = typeof Row.Type;

export const Ship = Schema.Struct({
  root: Session.ID,
  form: Schema.optionalKey(Schema.String),
  callID: Schema.String,
  said: Schema.optionalKey(Schema.String),
  told: Schema.Boolean,
  at: Schema.Int,
  ended: Schema.optionalKey(Schema.Int),
  rows: Schema.Array(Row),
  owner: Owner,
});
export type Ship = typeof Ship.Type;

type Result = { readonly state: Stage; readonly note?: string; readonly reported?: boolean };
type Hooks = {
  readonly spend: (root: string, go: string, item: Item) => Effect.Effect<string | undefined>;
  readonly landing: (
    ship: Ship,
    index: number,
    state: "landing" | "landed" | "failed" | "unknown",
  ) => Effect.Effect<void>;
  readonly changed: Effect.Effect<void>;
};

const prefix = "set/";
const RUNNING = Symbol.for("opencode.publish.sets");
const LOCKS = Symbol.for("opencode.publish.locks");
const host = globalThis as typeof globalThis & {
  [RUNNING]?: Map<string, string>;
  [LOCKS]?: Map<string, Semaphore.Semaphore>;
};
const running: Map<string, string> = (host[RUNNING] ??= new Map());
const locks: Map<string, Semaphore.Semaphore> = (host[LOCKS] ??= new Map());
const alone =
  (root: string) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) => {
    const lock = locks.get(root) ?? Semaphore.makeUnsafe(1);
    locks.set(root, lock);
    return lock.withPermit(work);
  };
export const shipping = (root: string, callID?: string) =>
  callID === undefined ? running.has(root) : running.get(root) === callID;

const decode = Schema.decodeUnknownOption(Ship, { onExcessProperty: "error" });
const local = ({ effect }: Row) => candidate({ effects: [effect] });
const stops = ({ state }: Row) => state === "failed" || state === "unknown";
const words = {
  held: "held back",
  waiting: "waiting",
  started: "started",
  done: "done",
  failed: "failed",
  unknown: "outcome unknown, check before offering it again",
  unreached: "not reached",
} satisfies Record<Stage, string>;
const marks = { held: "–", waiting: "·", started: "◐", done: "✓", failed: "✗", unknown: "?", unreached: "·" };

const label = ({ item }: Row) => `${headers[item.kind]}: ${name(item)}`;
const said = ({ state, reported }: Row) => (reported && state === "done" ? "done, as you reported" : words[state]);

const line = (note: string) =>
  note
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 300)
    .toWellFormed();

export const progress = ({ callID, form, rows }: Ship): Progress => ({
  callID,
  ...(form && { formID: form }),
  items: rows.map(({ item: { id, kind, target }, state, reported, note }) => ({
    id,
    kind,
    target,
    state,
    ...(reported && { reported }),
    ...(note && { note: line(note) }),
  })),
});

function summary({ rows }: Ship) {
  return `Publish: ${rows.map((row) => `${marks[row.state]} ${label(row)}`).join(", ")}`;
}

function body(ship: Ship, next?: Row) {
  const { rows, form, said: message } = ship;
  const by = message
    ? `Cullyn approved this post by typing "just send it" (${message}).`
    : form
      ? `The user answered Publish form ${form}.`
      : "The running plan pre-approved this set.";
  const lines = rows.flatMap((row) => [
    `${row.item.id}. ${label(row)}: ${said(row)}${row.note ? `. ${row.note}` : ""}`,
    `   Target: ${JSON.stringify(row.item.target)}`,
  ]);
  const last = next
    ? [
        `Run ${next.item.id} now, exactly as approved and once: ${JSON.stringify(next.item.body)}`,
        `Then call publish({ report: { item: "${next.item.id}", outcome, note } }) alone. Nothing after it starts until you report it done. Report failed or unknown if it didn't clearly work, and don't retry it.`,
      ]
    : [
        "Every approval here is spent. Don't repeat any of it. Anything held back, failed or not reached needs a new offer.",
      ];
  return [by, ...lines, ...last].join("\n");
}

export function changes(form: string, items: readonly Item[], request: string) {
  return [
    `The user asked for changes on Publish form ${form}. Nothing was approved and nothing ran.`,
    ...items.map(({ id, kind, target }) => `${id}. ${headers[kind]} ${JSON.stringify(target)}`),
    `Request: ${JSON.stringify(request)}`,
    "Apply it, then call publish again with the whole set for a fresh approval.",
  ].join("\n");
}

export function ships(ctx: Plugin.Context, hooks: Hooks) {
  const { storage, session } = ctx;
  const read = (root: string) =>
    storage.get(prefix + root).pipe(Effect.map((value) => Option.getOrUndefined(decode(value))));
  const save = (ship: Ship) =>
    storage.set(prefix + ship.root, structuredClone({ ...ship, owner: self(), at: Date.now() })).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (ship.ended) running.delete(ship.root);
          else running.set(ship.root, ship.callID);
        }),
      ),
      Effect.tap(() => hooks.changed),
    );
  const put = (ship: Ship, at: number, result: Result): Ship => ({
    ...ship,
    rows: ship.rows.map((row, index) => (index === at ? { ...row, ...result } : row)),
  });

  const tell = (ship: Ship, next?: Row) =>
    session.synthetic({
      sessionID: ship.root,
      description: summary(ship),
      text: body(ship, next),
      metadata: {
        source: "publish",
        state: ship.told || !ship.form ? "result" : "answered",
        ...progress(ship),
        ...(ship.said && { said: ship.said }),
        decisions: ship.rows.map(({ state }) => (state === "held" ? "hold" : "approved")),
      },
    });

  const end = Effect.fn("publish.end")(function* (ship: Ship) {
    const rows = ship.rows.map((row) => (row.state === "waiting" ? { ...row, state: "unreached" as const } : row));
    const ended = { ...ship, rows, ended: Date.now() };
    if (ended.rows.some(local)) candidates.delete(ship.root);
    yield* save(ended);
    yield* tell(ended).pipe(
      Effect.catchCause((cause) => Effect.logError("publish: set result not delivered", { root: ship.root, cause })),
    );
  });

  const perform = (ship: Ship, at: number): Effect.Effect<Result> => {
    const { effect, item, push: prepared, account } = ship.rows[at];
    if (prepared) return Effect.promise(() => push(prepared));
    if (effect.type === "post")
      return Effect.promise(async () => {
        const checked = await fresh(effect, item);
        if (!checked.now) return { state: "failed", note: `Not sent. ${checked.problem}` };
        if (checked.now.account !== account)
          return { state: "failed", note: "Not sent. The signed-in account changed." };
        return post(effect, checked.now);
      });
    return land(local(ship.rows[at])!).pipe(
      Effect.tap(({ state }) => hooks.landing(ship, at, state === "done" ? "landed" : state)),
    );
  };

  const release = Effect.fn("publish.release")(function* (ship: Ship, row: Row) {
    yield* tell(ship, row);
    yield* save({ ...ship, told: true });
  });

  const step = Effect.fn("publish.step")(function* (ship: Ship, at: number) {
    const row = ship.rows[at];
    const open = yield* session.get({ sessionID: ship.root }).pipe(Effect.option);
    if (Option.isNone(open) || ineligible(open.value)) {
      yield* end(ship);
      return;
    }
    const refused = row.go && (yield* hooks.spend(ship.root, row.go, row.item));
    if (refused) {
      yield* end(put(ship, at, { state: "unreached", note: refused }));
      return;
    }
    const started = put(ship, at, { state: "started" });
    yield* save(started);
    if (row.item.kind === "deploy" && !local(row)) return yield* release(started, row);
    if (local(row)) yield* hooks.landing(ship, at, "landing");
    const next = put(started, at, yield* perform(started, at));
    yield* save(next);
    return next;
  }, Effect.uninterruptible);

  const advance = (ship: Ship): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      if (ship.ended || ship.rows.some(({ state }) => state === "started")) return;
      const at = ship.rows.findIndex(({ state }) => state === "waiting");
      if (at < 0 || ship.rows.some(stops)) return yield* end(ship);
      const next = yield* step(ship, at);
      if (next) yield* advance(next);
    });

  const logged =
    (root: string) =>
    <A, E, R>(work: Effect.Effect<A, E, R>) =>
      work.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("publish: approved set stopped", { root, cause }),
        ),
      );

  const drive = (root: string) =>
    read(root).pipe(
      Effect.flatMap((ship) => (ship ? advance(ship) : Effect.void)),
      alone(root),
      logged(root),
    );

  const check = Effect.fn("publish.recheck")(function* (row: Row) {
    if (row.push) {
      const seen = yield* Effect.promise(() => landed(row.push!));
      return seen ?? { state: "unknown" as const, note: "The server restarted while it was pushing." };
    }
    if (row.effect.type === "post" && row.account) {
      const { effect, account } = row;
      return yield* Effect.promise(() => confirm(effect, account));
    }
    const refs = yield* inspect(local(row)!);
    return refs === "tip"
      ? { state: "done" as const, note: "Verified after a restart." }
      : { state: "unknown" as const, note: "The server restarted while it was landing." };
  });

  const resume = (root: string) =>
    Effect.gen(function* () {
      const ship = yield* read(root);
      if (!ship || ship.ended || foreign(ship.owner)) return;
      running.set(root, ship.callID);
      const held = ship.rows.find(local);
      if (held) candidates.set(root, local(held)!);
      const at = ship.rows.findIndex(({ state }) => state === "started");
      if (at < 0) return yield* advance(ship);
      const row = ship.rows[at];
      if (row.item.kind === "deploy" && !local(row)) return ship.told ? undefined : yield* release(ship, row);
      const next = put(ship, at, yield* check(row));
      yield* save(next);
      yield* advance(next);
    }).pipe(alone(root), logged(root));

  const report = Effect.fn("publish.report")(function* (root: string, { item, outcome, note }: Report) {
    const ship = yield* read(root);
    const at = ship && !ship.ended ? ship.rows.findIndex((row) => row.item.id === item && row.state === "started") : -1;
    if (!ship || at < 0) return false;
    yield* save(put(ship, at, { state: outcome, note, reported: true }));
    return true;
  });

  const create = (
    base: Pick<Ship, "root" | "callID" | "form" | "said">,
    rows: readonly Omit<Row, "state">[],
    decisions?: readonly Decision[],
  ): Ship => ({
    ...base,
    owner: self(),
    at: Date.now(),
    told: false,
    rows: rows.map((row, index) => ({
      ...row,
      state: row.go || decisions?.[index].kind === "approved" ? "waiting" : "held",
    })),
  });

  const list = Effect.fn("publish.sets")(function* () {
    const page = yield* storage.scan({ prefix, limit: 1000 });
    return page.entries.flatMap(({ key, value }) => {
      const ship = Option.getOrUndefined(decode(value));
      return ship && !ship.ended ? [ship] : [];
    });
  });

  return {
    read,
    save,
    drive,
    resume,
    report: (root: string, given: Report) => report(root, given).pipe(alone(root)),
    create,
    list,
    remove: (root: string) => storage.remove(prefix + root),
  };
}
export type Ships = ReturnType<typeof ships>;
