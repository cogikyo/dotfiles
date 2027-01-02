import type { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Effect, Exit, Option, Schedule, Schema, Semaphore, type Scope } from "effect";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ineligible } from "../done/state.ts";
import { aim, type Due, landed as pushed, send as push } from "../guard/push.ts";
import { candidates, root as dotfiles } from "../guard/release.ts";
import { opened } from "../mail/store.ts";
import { workWait } from "../mail/verdicts.ts";
import { alert, arrived } from "../question/arrived.ts";
import { halts, stopped } from "../sessions/hold.ts";
import { due as followed, follow, noted } from "./follow.ts";
import { Item } from "./item.ts";
import { afterLanding, land, settled as landed } from "./landing.ts";
import { Effect as Action, headers, name, type Decision, type Rebase as Submission, type Report } from "./offer.ts";
import { confirm, fresh, send as post } from "./post.ts";
import { here } from "./pending.ts";
import { barred, evaluate, local, pause, Rebase, replayBase } from "./rebase.ts";
import { type Attempt, reason as detailOf, short, turn } from "./replay.ts";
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
  onto: Schema.optionalKey(Rebase.fields.onto),
  rebase: Schema.optionalKey(Rebase),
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
  quiet: Schema.optionalKey(Schema.Literal(true)),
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

type Result = Pick<Row, "state" | "tip" | "onto" | "rebase" | "remark" | "note" | "reported">;
type Hooks = {
  readonly file: string;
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
const handed = (row: Row) => row.item.kind === "buy" || (row.item.kind === "deploy" && !local(row));
export const settled = ({ ended, notices }: Ship) => !!ended && notices.every(({ delivered }) => delivered);
export const approved = ({ rows }: Ship) => rows.some(({ state }) => state !== "held");
export const kinds = ({ rows, request }: Ship): Decision["kind"][] =>
  rows.map(({ state }) => (state !== "held" ? "approved" : request ? "changes" : "hold"));

function due({ rows }: Ship, row: Row): Due | { state: "failed"; note: string } {
  const prepared = row.push!;
  if (prepared.base && row.tip) return followed(prepared, row.tip, row.onto);
  const landing = rows.find(local);
  if (landing?.state !== "done" || !landing.tip) return prepared;
  const replays = local(landing)!;
  const common = path.join(dotfiles, ".git");
  if (landing.tip === replays.tip || !prepared.target.startsWith(`${common} `)) return prepared;
  const follows =
    !prepared.old && prepared.commit === replays.tip && prepared.target === aim(common, prepared.remote, "master");
  if (landing.rebase && (!follows || row.item.ask || prepared.remote !== "origin"))
    return {
      state: "failed",
      note: "Not pushed. Only an ordinary push of the approved tip to dotfiles origin master can follow a rebase.",
    };
  if (!follows) return prepared;
  return { ...prepared, commit: landing.tip, onto: landing.onto, replays: { base: replays.base, tip: replays.tip } };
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
    ? `Cullyn approved this ${what} in chat (${message}).`
    : form
      ? `The user answered Publish form ${form}.`
      : "The running plan pre-approved this set.";
  const lines = rows.flatMap((row) => [
    `${row.item.id}. ${label(row)}: ${said(row)}${row.note && row !== next ? `. ${row.note}` : ""}`,
    `   Target: ${JSON.stringify(row.item.target)}`,
    ...(next && row.state === "done" && row.rebase && row.tip ? [`   Landed commit: ${row.tip}`] : []),
  ]);
  if (next?.rebase?.phase === "paused") {
    const { original, onto, reason: why, attempts, maxAttempts, expiresAt } = next.rebase;
    return [
      by,
      ...lines,
      `Paused ${next.item.id}: ${why} Rebase ${original.branch ?? original.tip} onto master ${onto} or a newer master.`,
      `Only mechanical fixes qualify. Passing tests alone never prove equivalence. ${maxAttempts - attempts} attempts left until ${new Date(expiresAt).toISOString()}.`,
      `Rerun checks, then call publish({ rebase: { item: "${next.item.id}", tip, summary } }) with the full commit ID and a one-line explanation.`,
      "If behavior or risk changes, call publish({ withdraw: true }) to abandon the pause and offer the changed work for fresh approval.",
    ].join("\n");
  }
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

function store(ctx: Plugin.Context, hooks: Hooks) {
  const { storage } = ctx;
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
  return { ctx, hooks, read, save };
}
type Store = ReturnType<typeof store>;

const put = (ship: Ship, at: number, result: Result): Ship => ({
  ...ship,
  ...(result.rebase && { since: ship.since ?? ship.at }),
  rows: ship.rows.with(at, { ...ship.rows[at], ...result }),
});

const owe = (ship: Ship, fields: Pick<Notice, "item" | "restart" | "quiet"> = {}): Ship => ({
  ...ship,
  notices: [...ship.notices, { id: SessionMessage.ID.create(), ...fields, delivered: false }],
});

const messageFor = (ship: Ship, { id, item, restart }: Notice) => {
  const { root, form, said: message, since = 0, rows, notices } = ship;
  const { items, ...call } = progress(ship);
  const answered = (form ?? message) && notices[0].id === id;
  const next = rows.find((row) => row.item.id === item && row.state === "started");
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

function delivery({ ctx: { session }, hooks, save }: Store) {
  const deliver = Effect.fn("publish.deliver")(function* (ship: Ship) {
    let told = ship;
    for (const notice of ship.notices.filter(({ delivered }) => !delivered)) {
      const message = messageFor(told, notice);
      let quiet = !!notice.quiet;
      if (notice.restart) {
        const open = yield* Effect.exit(session.get({ sessionID: ship.root }));
        quiet = Exit.isSuccess(open) && !!shut(open.value);
      }
      const sent = yield* arrived(session.synthetic(quiet ? { ...message, resume: false } : message)).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis") }),
      );
      if (!sent && (approved(told) || told.request))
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

  const end = Effect.fn("publish.end")(function* (ship: Ship, quiet = false) {
    const rows = ship.rows.map((row) => (row.state === "waiting" ? { ...row, state: "unreached" as const } : row));
    const at = rows.findIndex((row) => row.state === "done" && local(row));
    if (at >= 0) {
      const row = rows[at];
      const { branch, tip } = local(row)!;
      const result = yield* Effect.promise((signal) =>
        afterLanding(
          {
            file: hooks.file,
            repo: dotfiles,
            branch,
            tip: row.rebase?.submitted?.tip ?? tip,
            root: ship.root,
            message: ship.callID,
          },
          signal,
        ),
      );
      const note = [row.note, result].filter(Boolean).join(" ");
      rows[at] = { ...row, note };
    }
    const notices = ship.notices.filter((notice) => notice.delivered || !notice.item);
    const ended = owe({ ...ship, notices, rows, ended: Date.now() }, quiet ? { quiet: true } : {});
    if (ended.rows.some(local)) candidates.delete(ship.root);
    yield* save(ended);
    yield* record(ended);
    yield* deliver(ended);
  });
  return { deliver, record, end };
}
type Services = Store & ReturnType<typeof delivery>;

const expired = (paused: Rebase) => Date.now() >= paused.expiresAt;
const limit = (paused: Rebase) =>
  expired(paused)
    ? "The rebase approval expired."
    : paused.attempts >= paused.maxAttempts
      ? "The rebase attempt limit was reached."
      : undefined;

const blocked = Effect.fn("publish.blocked")(function* ({ ctx, hooks }: Store, ship: Ship, paused: Rebase) {
  const open = yield* ctx.session.get({ sessionID: ship.root }).pipe(Effect.option);
  if (Option.isNone(open) || ineligible(open.value) || !here({ ctx }, open.value.location))
    return "The session is no longer eligible.";
  return yield* Effect.try(() => barred(hooks.file, open.value, ship, paused)).pipe(
    Effect.orElseSucceed(() => "Could not verify Stop or guest access."),
  );
});

function outcomeNote(row: Row, outcome: Result): Result {
  const { rebase } = row;
  const tip = outcome.tip ?? row.tip;
  if (!rebase?.submitted || !tip || outcome.state !== "done") return outcome;
  const action = row.push ? "Pushed" : "Landed";
  const note = `${action} ${short(tip)} from approved ${short(rebase.original.tip)}: ${rebase.submitted.summary}.`;
  return { ...outcome, note: [note, outcome.remark ?? row.remark].filter(Boolean).join(" ") };
}

const perform = Effect.fn("publish.perform")(function* (services: Services, ship: Ship, at: number) {
  const { save } = services;
  const row = ship.rows[at];
  const { effect, item, push: prepared, account, rebase } = row;
  if (effect.type === "post")
    return yield* Effect.promise(async (): Promise<Result> => {
      const checked = await fresh(effect, item);
      if (!checked.now) return { state: "failed", note: `Not sent. ${checked.problem}` };
      if (checked.now.account !== account) return { state: "failed", note: "Not sent. The signed-in account changed." };
      return post(effect, checked.now);
    });
  const base = replayBase(row);
  if (prepared && !base) {
    const target = due(ship, row);
    if ("state" in target) return target;
    const approval = ship.rows.find(local)?.rebase;
    if (approval && target.commit !== prepared.commit) {
      const why = yield* blocked(services, ship, approval);
      if (why) return { state: "failed" as const, note: `Not pushed. ${why}` };
    }
    return yield* Effect.promise(() => push(target));
  }
  let kept: Attempt | undefined;
  const keep = Effect.fn("publish.keep")(function* (attempt?: Attempt) {
    if (rebase && attempt) {
      const why = yield* blocked(services, ship, rebase);
      if (why) return yield* Effect.fail(new Error(why));
    }
    kept = attempt;
    yield* save(put(ship, at, { state: "started", ...attempt }));
  });
  const again = Effect.onInterrupt(() =>
    save(rebase ? ship : put(ship, at, { state: "waiting" })).pipe(
      Effect.catchCause((cause) => Effect.logError("publish: stopped change not put back", { root: ship.root, cause })),
    ),
  );
  const work = prepared
    ? follow({ ...prepared, base: base! }, keep, rebase?.submitted)
    : land(local(row)!, keep, rebase?.submitted);
  const outcome = yield* work.pipe(again);
  if (outcome.state !== "rebase") return outcomeNote(row, { ...outcome, ...kept });
  const detail = line(outcome.detail);
  const paused = yield* Effect.tryPromise((signal) => pause(signal, row, outcome.onto, detail)).pipe(Effect.option);
  if (Option.isNone(paused)) return { state: "failed" as const, note: detail };
  const why = limit(paused.value) ?? (yield* blocked(services, ship, paused.value));
  if (why) return { state: "failed" as const, note: `${detail} ${why}` };
  return { state: "started" as const, rebase: paused.value, note: `Paused for rebase: ${detail}` };
});

const runItem = Effect.fn("publish.runItem")(function* (services: Services, ship: Ship, at: number) {
  const outcome = yield* perform(services, ship, at);
  const updated = put(ship, at, outcome);
  const next = outcome.state === "started" ? owe(updated, { item: ship.rows[at].item.id }) : updated;
  yield* services.save(next);
  yield* services.record(next);
  return next;
}, Effect.uninterruptible);

const step = Effect.fn("publish.step")(function* (services: Services, ship: Ship, at: number) {
  const {
    ctx: { session },
    end,
    hooks,
    save,
    deliver,
  } = services;
  const row = ship.rows[at];
  const open = yield* session.get({ sessionID: ship.root }).pipe(Effect.option);
  if (Option.isNone(open) || shut(open.value)) {
    yield* end(ship);
    return;
  }
  const root = open.value;
  const stop = stopped(root);
  const still = () => opened(hooks.file, (db) => halts(db, root));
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
  return yield* runItem(services, started, at);
}, Effect.uninterruptible);

function execution(services: Services) {
  const { hooks, save, deliver, end, read } = services;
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
      const work = step(services, told, at);
      const next = yield* local(told.rows[at]) ? turn(work) : work;
      if (next) yield* advance(next);
    });

  const drive = (root: string) =>
    read(root).pipe(
      Effect.flatMap((ship) => (ship ? advance(ship) : Effect.void)),
      alone(root),
      logged(root),
    );
  return { advance, drive };
}
type Runner = Services & ReturnType<typeof execution>;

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

const check = Effect.fn("publish.recheck")(function* (ship: Ship, at: number) {
  const row = ship.rows[at];
  if (row.push) {
    if (replayBase(row) && !row.tip) return { state: "waiting" as const };
    const target = due(ship, row);
    if ("state" in target) return target;
    const seen = yield* Effect.promise(() => pushed(target));
    return seen
      ? noted(seen, row.remark)
      : { state: "unknown" as const, note: "The server restarted while it was pushing." };
  }
  if (row.effect.type === "post" && row.account) {
    const { effect, account, revision } = row;
    return yield* Effect.promise(() => confirm(effect, { account, revision }));
  }
  return yield* Effect.promise(() => landed(local(row)!, row, row.rebase?.submitted));
});

function recovery(runner: Runner) {
  const { read, save, record, deliver, end, advance } = runner;
  const verified = Effect.fn("publish.verified")(function* (ship: Ship) {
    const at = ship.rows.findIndex((row) => row.state === "started" && !handed(row));
    const row = ship.rows[at];
    const paused = row?.rebase;
    let next = ship;
    if (paused && (paused.phase === "paused" || !row.tip)) {
      const why = limit(paused) ?? (yield* blocked(runner, ship, paused));
      if (why) {
        yield* end(put(ship, at, { state: "failed", note: why }), true);
        return;
      }
      if (paused.phase === "applying") {
        const { submitted, ...fields } = paused;
        const reason = "The server restarted before applying the rebase.";
        const rebase = { ...fields, phase: "paused" as const, reason };
        next = owe(put(ship, at, { state: "started", rebase, note: reason }), { item: row.item.id });
      }
    } else if (row) next = put(ship, at, outcomeNote(row, yield* check(ship, at)));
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
      const next = yield* verified(ship);
      if (next) yield* advance(next);
    }).pipe(alone(root), logged(root));

  const abandon = (root: string) =>
    Effect.gen(function* () {
      const ship = yield* read(root);
      if (!ship || foreign(ship.owner)) return;
      if (ship.ended) yield* deliver(ship);
      else {
        const next = yield* verified(ship);
        const note = "Its session was deleted before it was reported.";
        if (next)
          yield* end(
            {
              ...next,
              rows: next.rows.map((row) =>
                row.state !== "started"
                  ? row
                  : {
                      ...row,
                      state: row.rebase?.phase === "paused" ? ("failed" as const) : ("unknown" as const),
                      note,
                    },
              ),
            },
            true,
          );
      }
      yield* runner.ctx.storage.remove(prefix + root);
      running.delete(root);
    }).pipe(alone(root), logged(root));
  return { resume, abandon };
}

function active(ship: Ship | undefined, phase: Rebase["phase"]) {
  if (!ship || ship.ended || foreign(ship.owner) || !shipping(ship.root, ship.callID)) return;
  const started = ship.rows.filter((row) => row.state === "started");
  const row = started[0];
  if (started.length !== 1 || row.rebase?.phase !== phase) return;
  return { ship, row, at: ship.rows.indexOf(row), paused: row.rebase };
}

const cancel = Effect.fn("publish.cancelRebase")(function* (runner: Runner, root: string, why?: string) {
  const original = active(yield* runner.read(root), "paused");
  if (!original) return false;
  return yield* Effect.gen(function* () {
    const current = active(yield* runner.read(root), "paused");
    if (!current || original.ship.callID !== current.ship.callID || original.at !== current.at) return false;
    const { ship, at, paused } = current;
    const note = why ?? limit(paused) ?? (yield* blocked(runner, ship, paused));
    if (!note) return false;
    yield* runner.end(put(ship, at, { state: "failed", note }), true);
    return true;
  }).pipe(alone(root));
});

const applyRebase = Effect.fn("publish.applyRebase")(function* (runner: Runner, expected: Ship) {
  const current = active(yield* runner.read(expected.root), "applying");
  if (
    !current ||
    current.ship.callID !== expected.callID ||
    current.row.tip ||
    !current.paused.submitted ||
    !isDeepStrictEqual(current.paused, expected.rows[current.at]?.rebase)
  )
    return;
  const { row, ship, at } = current;
  const work = runItem(runner, ship, at);
  const next = yield* local(row) ? turn(work) : work;
  yield* runner.advance(next);
});

const refuse = (message: string) => new Tool.Error({ message });
const failure = (error: unknown) =>
  error instanceof Tool.Error
    ? error
    : refuse("Publish could not confirm the rebase state. Check the set before proceeding.");
function working(session: Session.Info) {
  const { busy, idle } = session.time;
  return busy && (!idle || DateTime.toEpochMillis(idle) < DateTime.toEpochMillis(busy));
}

const rebase = Effect.fn("publish.rebase")(function* (
  runner: Runner,
  context: Tool.Context,
  input: Submission,
  run: { scope: Scope.Scope; closed?: boolean },
) {
  const { sessionID: root } = context;
  const { ctx, read, save, end } = runner;
  if (run.closed || context.agent !== "collab" || context.automation || context.codemode)
    return yield* refuse("Only a running top-level Collab can submit a rebase.");
  const current = active(yield* read(root), "paused");
  if (!current || current.row.item.id !== input.item) return yield* refuse(`No paused rebase for ${input.item}.`);
  const { ship, row, at, paused } = current;
  const fail = (currentShip: Ship, note: string) =>
    end(put(currentShip, at, { state: "failed", note }), true).pipe(Effect.andThen(refuse(note)));
  const why = limit(paused) ?? (yield* blocked(runner, ship, paused));
  if (why) return yield* fail(ship, why);
  const session = yield* ctx.session.get({ sessionID: root }).pipe(Effect.orDie);
  if (!working(session)) return yield* refuse("Only a running top-level Collab can submit a rebase.");
  const counted = { ...paused, attempts: paused.attempts + 1 };
  const pending = put(ship, at, { state: "started", rebase: counted });
  yield* save(pending);
  const verdict = yield* Effect.exit(evaluate(ctx, row, counted, input));
  const closed = expired(counted) ? "The rebase approval expired." : yield* blocked(runner, pending, counted);
  if (closed) return yield* fail(pending, closed);
  if (Exit.isFailure(verdict)) {
    const error = Cause.squash(verdict.cause);
    const problem = line(error instanceof Error ? detailOf(error) : "The rebase could not be verified.");
    const left = counted.maxAttempts - counted.attempts;
    if (left) return yield* refuse(`${problem} ${left} rebase attempt${left === 1 ? "" : "s"} left.`);
    return yield* fail(pending, `${problem} Rebase attempt limit reached. Offer a new set.`);
  }
  const applying = put(pending, at, {
    state: "started",
    rebase: { ...counted, phase: "applying", submitted: verdict.value },
    note: "Checking the mechanical rebase.",
  });
  yield* save(applying).pipe(
    Effect.andThen(applyRebase(runner, applying).pipe(alone(root), logged(root), Effect.forkIn(run.scope))),
    Effect.uninterruptible,
  );
  return { content: "Mechanical rebase verified. Running isolated checks and landing now; the result will follow." };
});

function rebases(runner: Runner) {
  const clear = (root: string, why?: string) => cancel(runner, root, why).pipe(logged(root));
  const sweep = Effect.suspend(() =>
    Effect.forEach(
      [...running.keys()],
      (root) =>
        runner.read(root).pipe(
          Effect.flatMap((ship) => {
            const item = active(ship, "paused");
            return item && expired(item.paused) ? clear(root) : Effect.void;
          }),
          logged(root),
        ),
      { discard: true },
    ),
  );
  const withdrawPaused = (root: string) =>
    cancel(runner, root, "Abandoned paused rebase before landing.").pipe(Effect.mapError(failure));
  return {
    rebase: (context: Tool.Context, input: Submission, run: { scope: Scope.Scope; closed?: boolean }) =>
      rebase(runner, context, input, run).pipe(alone(context.sessionID), Effect.mapError(failure)),
    withdrawPaused,
    clear,
    sweep,
  };
}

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

export function ships(ctx: Plugin.Context, hooks: Hooks) {
  const base = store(ctx, hooks);
  const services = { ...base, ...delivery(base) };
  const runner = { ...services, ...execution(services) };
  const { read, save, drive } = runner;
  const { storage } = ctx;
  const report = Effect.fn("publish.report")(function* (root: string, { item, outcome, note }: Report) {
    const ship = yield* read(root);
    const at = ship?.rows.findIndex((row) => row.item.id === item && row.state === "started" && handed(row)) ?? -1;
    if (!ship || at < 0) return false;
    const notices = ship.notices.map((notice) => (notice.delivered ? notice : { ...notice, delivered: true }));
    yield* save(put({ ...ship, notices }, at, { state: outcome, note, reported: true }));
    return true;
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
    ...recovery(runner),
    ...rebases(runner),
    report: (root: string, given: Report) => report(root, given).pipe(alone(root)),
    create,
    list,
    adopt,
    busy,
  };
}
export type Ships = ReturnType<typeof ships>;
