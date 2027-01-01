import type { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Cause, Effect, Exit, Option, Schedule, Schema, Semaphore } from "effect";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { aim, type Due, landed as pushed, send as push } from "../guard/push.ts";
import { candidates, root as dotfiles } from "../guard/release.ts";
import { located, opened } from "../mail/store.ts";
import { workWait } from "../mail/verdicts.ts";
import { alert, arrived } from "../question/arrived.ts";
import { halts, stopped } from "../sessions/hold.ts";
import { due as followed, follow, noted } from "./follow.ts";
import { Item } from "./item.ts";
import { afterLanding, land, settled as landed } from "./landing.ts";
import {
  candidate,
  Effect as Action,
  headers,
  name,
  pushBrief,
  replayStep,
  type Decision,
  type Report,
} from "./offer.ts";
import { confirm, fresh, send as post } from "./post.ts";
import { type Attempt, turn } from "./replay.ts";
import { type Progress, Stage } from "./rpc.ts";
import { foreign, Owner, self } from "./owner.ts";
import { scan } from "./scan.ts";

export const Pushed = Schema.Struct({
  target: Schema.String,
  dir: Schema.String,
  remote: Schema.String,
  endpoint: Schema.String,
  ref: Schema.String,
  commit: Schema.String,
  old: Schema.optionalKey(Schema.String),
  base: Schema.optionalKey(Schema.String),
});

export const Row = Schema.Struct({
  item: Item,
  effect: Action,
  push: Schema.optionalKey(Pushed),
  account: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  go: Schema.optionalKey(Schema.String),
  tip: Schema.optionalKey(Schema.String),
  remark: Schema.optionalKey(Schema.String),
  state: Stage,
  reported: Schema.optionalKey(Schema.Boolean),
  note: Schema.optionalKey(Schema.String),
});
export type Row = typeof Row.Type;

const Notice = Schema.Struct({
  id: SessionMessage.ID,
  item: Schema.optionalKey(Schema.String),
  restart: Schema.optionalKey(Schema.Literal(true)),
  delivered: Schema.Boolean,
});
type Notice = typeof Notice.Type;

export const Ship = Schema.Struct({
  root: Session.ID,
  form: Schema.optionalKey(Schema.String),
  callID: Schema.String,
  said: Schema.optionalKey(Schema.String),
  request: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(Schema.Int),
  at: Schema.Int,
  ended: Schema.optionalKey(Schema.Int),
  rows: Schema.Array(Row),
  notices: Schema.Array(Notice),
  retire: Schema.optionalKey(Schema.Literal(true)),
  owner: Owner,
});
export type Ship = typeof Ship.Type;

type Result = Pick<Row, "state" | "tip" | "remark" | "note" | "reported">;
type Hooks = {
  readonly spend: (root: string, go: string, item: Item, by: string) => Effect.Effect<string | undefined>;
  readonly retire: (root: string, form: string, items: readonly Item[]) => Effect.Effect<void, unknown>;
  readonly landing: (
    ship: Ship,
    index: number,
    state: "landing" | "landed" | "failed" | "unknown" | "unused",
  ) => Effect.Effect<void>;
  readonly changed: Effect.Effect<void>;
};

const prefix = "set/";
const RUNNING = Symbol.for("opencode.publish.sets");
const LOCKS = Symbol.for("opencode.publish.locks");
const host = globalThis as typeof globalThis & {
  [RUNNING]?: Map<string, string>;
  [LOCKS]?: Map<string, Lock>;
};
type Lock = { readonly turn: Semaphore.Semaphore; users: number };
const running: Map<string, string> = (host[RUNNING] ??= new Map());
const locks: Map<string, Lock> = (host[LOCKS] ??= new Map());
const alone =
  (root: string) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const lock = locks.get(root) ?? { turn: Semaphore.makeUnsafe(1), users: 0 };
      locks.set(root, lock);
      lock.users++;
      return lock.turn.withPermit(work).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (--lock.users === 0) locks.delete(root);
          }),
        ),
      );
    });
export const shipping = (root: string, callID?: string) =>
  callID === undefined ? running.has(root) : running.get(root) === callID;

const decode = Schema.decodeUnknownOption(Ship, { onExcessProperty: "error" });
const local = ({ effect }: Row) => candidate({ effects: [effect] });
const replayBase = ({ item, push: prepared }: Row) =>
  prepared?.base && pushBrief(item.target, item.body)?.steps.includes(replayStep) ? prepared.base : undefined;
const handed = (row: Row) => row.item.kind === "buy" || (row.item.kind === "deploy" && !local(row));
export const settled = ({ ended, notices }: Ship) => !!ended && notices.every(({ delivered }) => delivered);
export const approved = ({ rows }: Ship) => rows.some(({ state }) => state !== "held");
export const kinds = ({ rows, request }: Ship): Decision["kind"][] =>
  rows.map(({ state }) => (state !== "held" ? "approved" : request ? "changes" : "hold"));

function due({ rows }: Ship, prepared: typeof Pushed.Type, tip?: string): Due {
  if (prepared.base && tip) return followed(prepared, tip);
  const landing = rows.find(local);
  const replays = landing && local(landing);
  if (landing?.state !== "done" || !landing.tip || landing.tip === replays?.tip) return prepared;
  const master = aim(path.join(dotfiles, ".git"), prepared.remote, "master");
  if (prepared.old || prepared.commit !== replays?.tip || prepared.target !== master) return prepared;
  return { ...prepared, commit: landing.tip, replays };
}

function shut(session: Session.Info) {
  const { park, ...metadata } = session.metadata ?? {};
  return ineligible(workWait(session.id, { park, ...metadata }) ? Object.assign({}, session, { metadata }) : session);
}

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

const lookup =
  "Look for the order with the seller. If it's there on the approved terms, report done. If it isn't, report unknown: a new order can take time to show.";
const otherTerms = "If money was taken on other terms, report unknown and say so in the note.";
const buyReport = ({ id }: Item) =>
  `call publish({ report: { item: "${id}", outcome, note } }) alone. Use done, failed or unknown. Put the order number or receipt in the note, never a card number.`;

function body(ship: Ship, next?: Row) {
  const { rows, form, said: message } = ship;
  const what = rows.length > 1 ? "set" : local(rows[0]) ? "landing" : rows[0].item.kind;
  const by = message
    ? `Cullyn approved this ${what} by typing "just send it" (${message}).`
    : form
      ? `The user answered Publish form ${form}.`
      : "The running plan pre-approved this set.";
  const lines = rows.flatMap((row) => [
    `${row.item.id}. ${label(row)}: ${said(row)}${row.note ? `. ${row.note}` : ""}`,
    `   Target: ${JSON.stringify(row.item.target)}`,
  ]);
  if (next?.item.kind === "buy")
    return [
      by,
      ...lines,
      `Cullyn approved exactly this purchase: ${JSON.stringify(next.item.body)}`,
      "Before paying, ask the seller for the item, final total and renewal as they are now, in a step of its own. The card's numbers may be out of date. If the total is higher, or anything else differs from the card, don't pay. Report failed, then offer a new card.",
      `Pay once. If it's unclear whether a payment went through, never pay on this approval again, whatever the seller shows. ${lookup}`,
      otherTerms,
      `Only after paying, or deciding not to, ${buyReport(next.item)}`,
    ].join("\n");
  const last = next
    ? [
        `Run ${next.item.id} now, exactly as approved and once: ${JSON.stringify(next.item.body)}`,
        `Then call publish({ report: { item: "${next.item.id}", outcome, note } }) alone. Nothing after it starts until you report it done. Report failed or unknown if it didn't clearly work, and don't retry it.`,
      ]
    : [
        "Every approval here is spent. Don't repeat any of it. Anything held back, failed or not reached needs a new offer.",
        ...(rows[0].item.kind === "buy"
          ? ["No purchase is approved now. Only `publish` opens a new card, and writing one in chat is not an offer."]
          : []),
      ];
  return [by, ...lines, ...last].join("\n");
}

function restarted({ item }: Row) {
  const what = name(item);
  return {
    description: `Check order: ${what}`,
    text: [
      `OpenCode restarted while this purchase was open: ${JSON.stringify(what)} from ${JSON.stringify(item.target)}. It may already be paid, so never pay on this approval again, whatever the seller shows.`,
      lookup,
      otherTerms,
      "Before you offer another card, check the seller again, and say on the card that the first payment may have gone through.",
      `Then ${buyReport(item)}`,
    ].join("\n"),
  };
}

function declined({ form, rows, request }: Ship) {
  if (!request)
    return {
      description: "Publish: not now",
      text: `The user chose Not now on Publish form ${form}. Nothing ran. Don't offer it again unless the user returns to it.`,
      resume: false,
    };
  const text = [
    `The user asked for changes on Publish form ${form}. Nothing was approved and nothing ran.`,
    ...rows.map(({ item: { id, kind, target } }) => `${id}. ${headers[kind]} ${JSON.stringify(target)}`),
    `Request: ${JSON.stringify(request)}`,
    "Apply it, then call publish again with the whole set for a fresh approval.",
  ].join("\n");
  return { description: "Publish: changes requested", text };
}

export function ships(ctx: Plugin.Context, hooks: Hooks) {
  const { storage, session } = ctx;
  const read = (root: string) =>
    storage.get(prefix + root).pipe(Effect.map((value) => Option.getOrUndefined(decode(value))));
  const save = (ship: Ship) =>
    storage.set(prefix + ship.root, structuredClone({ ...ship, owner: self(), at: Date.now() })).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (settled(ship)) running.delete(ship.root);
          else running.set(ship.root, ship.callID);
        }),
      ),
      Effect.tap(() => hooks.changed),
    );
  const put = (ship: Ship, at: number, result: Result): Ship => ({
    ...ship,
    rows: ship.rows.map((row, index) => (index === at ? { ...row, ...result } : row)),
  });

  const owe = (ship: Ship, fields: Pick<Notice, "item" | "restart"> = {}): Ship => ({
    ...ship,
    notices: [...ship.notices, { id: SessionMessage.ID.create(), ...fields, delivered: false }],
  });

  const note = (ship: Ship, { id, item, restart }: Notice) => {
    const { root, form, said: message, since = 0, rows, notices } = ship;
    const { items, ...call } = progress(ship);
    const answered = (form ?? message) && notices[0].id === id;
    const next = rows.find((row) => row.item.id === item);
    return {
      id,
      sessionID: root,
      ...(restart
        ? restarted(rows[0])
        : approved(ship)
          ? { description: summary(ship), text: body(ship, next) }
          : declined(ship)),
      metadata: {
        source: "publish",
        state: answered ? "answered" : "result",
        ...(answered && { at: since }),
        ...call,
        ...(approved(ship) && { items }),
        ...(message && { said: message }),
        decisions: kinds(ship),
      },
    };
  };

  const deliver = Effect.fn("publish.deliver")(function* (ship: Ship) {
    let told = ship;
    for (const notice of ship.notices.filter(({ delivered }) => !delivered)) {
      const message = note(told, notice);
      let quiet = false;
      if (notice.restart) {
        const open = yield* Effect.exit(session.get({ sessionID: ship.root }));
        quiet = Exit.isSuccess(open) && !!shut(open.value);
      }
      const here = yield* arrived(session.synthetic(quiet ? { ...message, resume: false } : message)).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
      );
      if (!here && (approved(told) || told.request))
        yield* Effect.tryPromise(() =>
          alert(
            "Publish result not delivered",
            `${message.description}. Its session is closed or deleted.${told.request ? `\n${told.request}` : ""}`,
          ),
        );
      told = {
        ...told,
        notices: told.notices.map((item) => (item.id === notice.id ? { ...item, delivered: true } : item)),
      };
      yield* save(told);
    }
    return told;
  });

  const record = (ship: Ship) => {
    const at = ship.rows.findIndex((row) => local(row));
    const state = ship.rows[at]?.state;
    if (state === "done") return hooks.landing(ship, at, "landed");
    if (state === "unreached") return hooks.landing(ship, at, "unused");
    return state === "failed" || state === "unknown" ? hooks.landing(ship, at, state) : Effect.void;
  };

  const end = Effect.fn("publish.end")(function* (ship: Ship) {
    const rows = ship.rows.map((row) => (row.state === "waiting" ? { ...row, state: "unreached" as const } : row));
    const at = rows.findIndex((row) => row.state === "done" && local(row));
    if (at >= 0) {
      const row = rows[at];
      const { branch, tip } = local(row)!;
      const result = yield* Effect.promise((signal) =>
        afterLanding(
          { file: located(ctx.app.channel), repo: dotfiles, branch, tip, root: ship.root, message: ship.callID },
          signal,
        ),
      );
      rows[at] = { ...row, note: [row.note, result].filter(Boolean).join(" ") };
    }
    const ended = owe({ ...ship, rows, ended: Date.now() });
    if (ended.rows.some(local)) candidates.delete(ship.root);
    yield* save(ended);
    yield* record(ended);
    yield* deliver(ended);
  });

  const perform = (ship: Ship, at: number): Effect.Effect<Result, unknown> => {
    const { effect, item, push: prepared, account } = ship.rows[at];
    if (effect.type === "post")
      return Effect.promise(async () => {
        const checked = await fresh(effect, item);
        if (!checked.now) return { state: "failed", note: `Not sent. ${checked.problem}` };
        if (checked.now.account !== account)
          return { state: "failed", note: "Not sent. The signed-in account changed." };
        return post(effect, checked.now);
      });
    let kept: Attempt | undefined;
    const keep = (attempt?: Attempt) => {
      kept = attempt;
      return save(put(ship, at, { state: "started", ...attempt }));
    };
    const saved = (outcome: Result) => ({ ...outcome, ...kept });
    const again = Effect.onInterrupt(() =>
      save(put(ship, at, { state: "waiting" })).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("publish: stopped change not put back", { root: ship.root, cause }),
        ),
      ),
    );
    if (prepared) {
      const base = replayBase(ship.rows[at]);
      if (!base) return Effect.promise(() => push(due(ship, prepared)));
      return follow({ ...prepared, base }, keep).pipe(Effect.map(saved), again);
    }
    return land(local(ship.rows[at])!, keep).pipe(Effect.map(saved), again);
  };

  const step = Effect.fn("publish.step")(function* (ship: Ship, at: number) {
    const row = ship.rows[at];
    const open = yield* session.get({ sessionID: ship.root }).pipe(Effect.option);
    if (Option.isNone(open) || shut(open.value)) {
      yield* end(ship);
      return;
    }
    const root = open.value;
    const stop = stopped(root);
    const still = () => opened(located(ctx.app.channel), (db) => halts(db, root));
    if (stop && (stop.at > (ship.since ?? ship.at) || (ship.since === undefined && still()))) {
      yield* end(put(ship, at, { state: "unreached", note: "Cullyn hit Stop before it started." }));
      return;
    }
    const refused = row.go && (yield* hooks.spend(ship.root, row.go, row.item, `${ship.callID}:${row.item.id}`));
    if (refused) {
      yield* end(put(ship, at, { state: "unreached", note: refused }));
      return;
    }
    const under = put(ship, at, { state: "started" });
    const started = handed(row) ? owe(under, { item: row.item.id }) : under;
    yield* save(started);
    if (handed(row)) return void (yield* deliver(started));
    if (local(row)) yield* hooks.landing(ship, at, "landing");
    const next = put(started, at, yield* perform(started, at));
    yield* save(next);
    yield* record(next);
    return next;
  }, Effect.uninterruptible);

  const retired = Effect.fn("publish.retired")(function* (ship: Ship) {
    const { retire, ...rest } = ship;
    if (!retire) return ship;
    yield* hooks.retire(
      ship.root,
      (ship.form ?? ship.said)!,
      ship.rows.map(({ item }) => item),
    );
    yield* save(rest);
    return rest;
  });

  const advance = (ship: Ship): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      const told = yield* deliver(yield* retired(ship));
      if (told.ended || told.rows.some(({ state }) => state === "started")) return;
      const at = told.rows.findIndex(({ state }) => state === "waiting");
      if (at < 0 || told.rows.some(stops)) return yield* end(told);
      const next = yield* local(told.rows[at]) ? turn(step(told, at)) : step(told, at);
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

  const check = Effect.fn("publish.recheck")(function* (ship: Ship, at: number) {
    const row = ship.rows[at];
    if (row.push) {
      if (replayBase(row) && !row.tip) return { state: "waiting" as const };
      const seen = yield* Effect.promise(() => pushed(due(ship, row.push!, row.tip)));
      return seen
        ? noted(seen, row.remark)
        : { state: "unknown" as const, note: "The server restarted while it was pushing." };
    }
    if (row.effect.type === "post" && row.account) {
      const { effect, account, revision } = row;
      return yield* Effect.promise(() => confirm(effect, { account, revision }));
    }
    return yield* Effect.promise(() => landed(local(row)!, row));
  });

  const verified = Effect.fn("publish.verified")(function* (ship: Ship) {
    const at = ship.rows.findIndex((row) => row.state === "started" && !handed(row));
    const next = at < 0 ? ship : put(ship, at, yield* check(ship, at));
    if (next !== ship) yield* save(next);
    yield* record(next);
    return next;
  });

  const resume = (root: string) =>
    Effect.gen(function* () {
      let ship = yield* read(root);
      if (!ship || settled(ship) || foreign(ship.owner)) return;
      const first = ship.rows[0];
      if (
        first.item.kind === "buy" &&
        first.state === "started" &&
        ship.notices[0]?.delivered &&
        !ship.notices.some(({ restart }) => restart) &&
        !isDeepStrictEqual(ship.owner, self())
      ) {
        ship = owe(ship, { restart: true });
        yield* save(ship);
      }
      const held = ship.rows.find(local);
      if (held && !ship.ended) candidates.set(root, local(held)!);
      yield* advance(yield* verified(ship));
    }).pipe(alone(root), logged(root));

  const abandon = (root: string) =>
    Effect.gen(function* () {
      const ship = yield* read(root);
      if (!ship || foreign(ship.owner)) return;
      if (ship.ended) yield* deliver(ship);
      else {
        const { rows, ...rest } = yield* verified(ship);
        const note = "Its session was deleted before it was reported.";
        yield* end({
          ...rest,
          rows: rows.map((row) => (row.state === "started" ? { ...row, state: "unknown" as const, note } : row)),
        });
      }
      yield* storage.remove(prefix + root);
      running.delete(root);
    }).pipe(alone(root), logged(root));

  const report = Effect.fn("publish.report")(function* (root: string, { item, outcome, note }: Report) {
    const ship = yield* read(root);
    const at = ship?.rows.findIndex((row) => row.item.id === item && row.state === "started" && handed(row)) ?? -1;
    if (!ship || at < 0) return false;
    const notices = ship.notices.map((notice) => (notice.delivered ? notice : { ...notice, delivered: true }));
    yield* save(put({ ...ship, notices }, at, { state: outcome, note, reported: true }));
    return true;
  });

  const create = (
    base: Pick<Ship, "root" | "callID" | "form" | "said" | "since">,
    rows: readonly Omit<Row, "state">[],
    decisions?: readonly Decision[],
  ): Ship => ({
    ...base,
    ...decisions?.flatMap((item) => (item.kind === "changes" ? { request: item.request } : []))[0],
    ...((base.form ?? base.said) && { retire: true }),
    owner: self(),
    at: Date.now(),
    notices: [],
    rows: rows.map((row, index) => ({
      ...row,
      state: row.go || decisions?.[index].kind === "approved" ? "waiting" : "held",
    })),
  });

  const list = () =>
    scan(storage, prefix).pipe(
      Effect.map((entries) =>
        entries.flatMap(({ value }) => {
          const ship = Option.getOrUndefined(decode(value));
          return ship && !settled(ship) ? [ship] : [];
        }),
      ),
    );

  const adopt = () =>
    list().pipe(
      Effect.tap((all) =>
        Effect.sync(() => {
          for (const { root, callID, owner } of all) if (!foreign(owner)) running.set(root, callID);
        }),
      ),
    );

  const busy = Effect.fn("publish.busy")(function* (root: string) {
    const last = yield* read(root);
    if (!last?.ended) return !!last;
    if (settled(last)) return false;
    yield* drive(root);
    const now = yield* read(root);
    return !!now && !settled(now);
  });

  return {
    read,
    save,
    drive,
    resume,
    report: (root: string, given: Report) => report(root, given).pipe(alone(root)),
    create,
    list,
    adopt,
    busy,
    abandon,
  };
}
export type Ships = ReturnType<typeof ships>;
