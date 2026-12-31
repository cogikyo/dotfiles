import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { Form } from "@opencode/schema/form";
import { Goal } from "@opencode/schema/goal";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { askedQuestion } from "../compact/guard.ts";
import { checkpoint } from "../compact/park.ts";
import { members } from "../done/state.ts";
import { deciding as mailHeld, follows, protect, sequence } from "../mail/admission.ts";
import { beforePark } from "../mail/consumer.ts";
import { opened, place } from "../mail/store.ts";
import { api as question, hasRunner, type Row } from "../question/rpc.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { parse } from "../workflow/parse.ts";
import type { Flow } from "../workflow/state.ts";
import { checkStep, substantiate, type Prerequisite } from "./basis.ts";
import { Ask, followup, form } from "./decision.ts";
import { loaded, waiting, type opener } from "./handoff.ts";
import { frozen, halts, reply } from "./hold.ts";
import { Asked, parked, Park } from "./park.ts";
import { blocker, type Handoff, StoppedBlocker } from "./proof.ts";
import { eligible } from "./roles.ts";
import { tag } from "./tags.ts";
import type { timers } from "./wait.ts";
import { draft } from "./wake.ts";
import { parkWrite, serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
const timestamped = Schema.is(Schema.Struct({ form: Schema.String, at: Schema.Finite }));
const decode = Schema.decodeUnknownOption(Ask, { onExcessProperty: "error" });
const missing = Schema.is(Schema.Struct({ _tag: Schema.Literal("Form.NotFoundError") }));
const unavailable = Schema.is(Schema.Struct({ type: Schema.Literal("rpc.unavailable") }));
const proposed = Schema.decodeUnknownOption(Asked, { onExcessProperty: "error" });
type Entry = {
  sequence: number;
  info: Form.Info;
  ask: typeof Ask.Type;
  busy?: number;
  directory: string;
  open?: ReturnType<typeof opener>;
  timer?: ReturnType<typeof setTimeout>;
};
const deadline = ({ wake }: Park) => (wake.kind === "time" || wake.kind === "soak" ? wake.at : Infinity);
type Site = {
  ctx: Plugin.Context;
  file: string;
  pending: Map<string, Entry>;
  watch: (entry: Entry) => void;
  show: (entry: Entry) => Promise<void>;
  activated: Promise<void>;
  warming: Set<string>;
};
declare global {
  var parkSites: Map<string, Site> | undefined;
}
const sites = (globalThis.parkSites ??= new Map());
const key = (file: string, loc: { directory: string; workspaceID?: string | null }) =>
  JSON.stringify([file, loc.directory, loc.workspaceID]);
const newer = `
  SELECT 1 FROM session_message WHERE session_id=?1 AND time_created>?2
    AND type IN ('user','synthetic','location-switched','compaction')
    AND NOT (type='synthetic' AND data ->> '$.metadata.source' IS 'commons') LIMIT 1`;
const saved = `SELECT id, directory, workspace_id AS workspaceID FROM session_v2
  WHERE parent_id IS NULL AND json_type(metadata,'$.parkAsk') IS NOT NULL`;

export const events = [
  "form.replied",
  "form.cancelled",
  "session.execution.started",
  "session.deleted",
  "session.moved",
  "session.metadata.updated",
  "location.shutdown",
  "plugin.updated",
] as const;

export async function carded(ctx: Plugin.Context, sessionID: string) {
  const [open, { questions }] = await Promise.all([
    // A folder that can't load can't show a card either.
    ctx.session.form.list({ sessionID }).catch(() => []),
    // `since` adds commands that are still running.
    ctx.rpc(question).list({ root: sessionID, since: Date.now() }),
  ]);
  return open.length > 0 || questions.length > 0;
}

function lookup(ctx: Plugin.Context, sessionID: string, formID: string) {
  return ctx.session.form.get({ sessionID, formID }).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
}

const holding = (data: string) => `CASE ${data} ->> '$.metadata.source'
      WHEN 'park' THEN ${data} ->> '$.metadata.state' IN ('declined','dismissed','continued')
        OR (?2 IN ('self','handoff') AND ${data} ->> '$.metadata.state' IN ('change','recheck'))
      WHEN 'workflow' THEN ${data} ->> '$.metadata.state' IN ('dismissed','delayed')
      WHEN 'question' THEN ${data} ->> '$.metadata.state' IN ('declined','dismissed')
        OR (?2 != 'menu' AND ${data} ->> '$.metadata.state' = 'closed' AND ${data} ->> '$.metadata.by' = 'user')
        OR (${data} ->> '$.metadata.state' = 'answered' AND EXISTS (
          SELECT 1 FROM json_tree(${data}, '$.metadata.answers')
          WHERE type = 'text' AND lower(trim(value)) IN ('keep open','keep open (recommended)')))
      WHEN 'publish' THEN ${data} ->> '$.metadata.state' = 'answered' AND EXISTS (
        SELECT 1 FROM json_each(${data}, '$.metadata.decisions') WHERE value = 'hold')
    END`;

const hold = `
  SELECT seq, time_created AS at, type
  FROM session_message WHERE session_id = ?1 AND (
    ${reply("lab")}
    OR (type = 'synthetic' AND ${holding("data")}))
  ORDER BY seq DESC LIMIT 1`;

const undelivered = `
  SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type = 'synthetic' AND ${holding("payload")} LIMIT 1`;

const superseded = `
  SELECT 1 FROM session_message WHERE session_id = ?1 AND type = 'synthetic'
    AND (seq >= ?2 OR time_created >= ?3)
    AND CASE data ->> '$.metadata.source'
      WHEN 'question' THEN data ->> '$.metadata.state' IN ('answered','reopened')
        AND coalesce(data ->> '$.metadata.by','user') = 'user'
      WHEN 'workflow' THEN data ->> '$.metadata.state' IN ('approved','revise','recheck','blocked')
      WHEN 'publish' THEN data ->> '$.metadata.state' IN ('answered','rejected')
      WHEN 'done' THEN data ->> '$.metadata.state' IN ('closed','research','archived','cleanup','recheck','retro')
      WHEN 'park' THEN data ->> '$.metadata.state' = 'confirmed'
      WHEN 'mail' THEN json_type(data, '$.metadata.completed') = 'true'
    END LIMIT 1`;

const publishOffers = Symbol.for("opencode.publish.offers2");
const workflowOffers = Symbol.for("opencode.workflow.offers");
const host = globalThis as typeof globalThis & {
  [publishOffers]?: ReadonlyMap<string, unknown>;
  [workflowOffers]?: ReadonlyMap<string, unknown>;
};

const occupied = ({ id, active }: ReturnType<typeof members>[number]) =>
  active || host[publishOffers]?.has(id) || host[workflowOffers]?.has(id);

function valid(session: Session) {
  return (
    eligible(session) &&
    !session.id.startsWith("ses_aut_") &&
    !session.metadata?.automation &&
    !session.revert &&
    !tag(session.title)?.flags.includes("refusals") &&
    (session.metadata?.park === undefined || parked(session.metadata)?.wake.kind === "wait")
  );
}

type Review = {
  offering?: number;
  own?: Form.Info;
  accepted?: Handoff;
  resume?: boolean;
  check?: Prerequisite;
  self?: string;
};

const locations = `
  SELECT id, directory, workspace_id AS workspaceID FROM session_v2
  WHERE id IN (SELECT value FROM json_each(?1))`;

type Tree = ReturnType<typeof members>;

async function asking(
  ctx: Plugin.Context,
  file: string,
  session: Session,
  { tree, own }: { tree: Tree; own?: Form.Info },
) {
  const ids = tree.filter((member) => !member.closed).map((member) => member.id);
  type Location = { id: string; directory: string; workspaceID: string | null };
  const rows = opened(file, (db) => db.query<Location, [string]>(locations).all(JSON.stringify(ids)));
  const root = rows.find(({ id }) => id === session.id);
  if (rows.length !== ids.length || root?.directory !== session.location.directory) return true;
  const pending = await Promise.all(
    rows.map(async (site) => {
      if (site !== root && !loaded(site)) return sites.has(key(file, site));
      const list = await ctx.session.form.list({ sessionID: site.id });
      return list.some((item) => !isDeepStrictEqual(item, own)) || waiting(site, site.id);
    }),
  );
  return pending.some(Boolean);
}

export async function quiet(ctx: Plugin.Context, file: string, session: Session, { offering, own }: Review) {
  const tree = members(file, session.id, offering);
  if (tree.some(occupied) || (await asking(ctx, file, session, { tree, own }))) return false;
  return offering === undefined || !askedQuestion(await ctx.session.context({ sessionID: session.id }));
}

export type Obstacle = "closed" | "decision" | "hold" | "work" | "busy";
type Held = { blocker?: Obstacle; flow?: Flow; questions?: readonly Row[] };

export async function obstacle(ctx: Plugin.Context, file: string, session: Session): Promise<Held> {
  if (!valid(session)) return { blocker: "closed" };
  const tree = members(file, session.id);
  if (tree.some(({ id }) => host[publishOffers]?.has(id) || host[workflowOffers]?.has(id)))
    return { blocker: "decision" };
  if (await asking(ctx, file, session, { tree })) return { blocker: "decision" };
  if (opened(file, (db) => db.query(undelivered).get(session.id, "menu"))) return { blocker: "hold" };
  const result = await held(ctx, file, session, "menu");
  if (!result.blocker && tree.some(({ active }) => active)) return { ...result, blocker: "busy" };
  return result;
}

async function held(ctx: Plugin.Context, file: string, session: Session, review: "menu" | Review): Promise<Held> {
  const { accepted, check } = review === "menu" ? {} : review;
  const source = review === "menu" ? "menu" : accepted ? "handoff" : check ? "self" : "review";
  const sessionID = session.id;
  const last = opened(file, (db) =>
    db.query<{ type: string; seq: number; at: number }, [string, string]>(hold).get(sessionID, source),
  );
  if (last && (last.type !== "user" || (accepted && (accepted.sent <= last.at || accepted.seq <= last.seq))))
    return { blocker: "hold" };
  const checks = () =>
    Promise.all([
      ctx.rpc(workflow).state({ sessionID }),
      ctx.rpc(Goal.Definition).get({ sessionID }),
      ctx.rpc(question).list({ root: sessionID, since: last?.at ?? 0 }),
    ]);
  const [{ flow, snoozing }, goal, { questions, omitted }] = await checks().catch(async (error: unknown) => {
    const site = sites.get(key(file, ctx.location));
    if (!site || !unavailable(error)) throw error;
    await Promise.race([site.activated, Bun.sleep(5000)]);
    return checks();
  });
  if (check && snoozing) return { blocker: "hold", flow };
  if (omitted) return { blocker: "decision", flow };
  const pending = questions.filter(
    ({ state, settled }) => state === "open" || (state === "closed" && settled?.by === "user"),
  );
  if (pending.length && (source !== "menu" || pending.some(hasRunner))) return { blocker: "decision", flow };
  if (
    questions.some(
      ({ settled }) =>
        settled?.by === "user" &&
        ((accepted && settled.at >= accepted.sent) ||
          settled.choices?.some((choice) => /^keep open(?: \(recommended\))?$/iu.test(choice.trim()))),
    )
  )
    return { blocker: "hold", flow };
  if (pending.length) return { questions: pending, flow };
  if (goal && goal.status !== "complete") return { blocker: "work", flow };
  if (flow) {
    const { steps, errors } = parse(flow.source);
    if (!steps.length || errors.length) return { blocker: "work", flow };
    if (check) checkStep(flow, steps, check);
  }
  return { flow };
}

function deciding(file: string, session: Session) {
  const { parkAsk, parkReturn } = session.metadata ?? {};
  return parkAsk !== undefined || parkReturn !== undefined || opened(file, (db) => halts(db, session));
}

export async function available(ctx: Plugin.Context, file: string, session: Session, review: Review = {}) {
  const { offering, accepted, resume, check, self } = review;
  if (!valid(session)) return false;
  if (check && deciding(file, session)) return false;
  if (resume && frozen(file, session)) return false;
  const sessionID = session.id;
  if (!(await quiet(ctx, file, session, review))) return false;
  const result = await held(ctx, file, session, review);
  if (result.blocker) return false;
  if (accepted && opened(file, (db) => db.query(superseded).get(sessionID, accepted.seq, accepted.sent))) return false;
  const fresh = members(file, sessionID, offering);
  if (!fresh.some((member) => member.id === sessionID && member.busy === (session.time.busy ?? null))) return false;
  if (fresh.some(occupied)) return false;
  if (check) {
    if (self && check.wake.kind !== "wait") beforePark(file, sessionID, check.wake, { self });
    substantiate(file, sessionID, check, result.flow);
  }
  return true;
}

export function proposals(
  ctx: Plugin.Context,
  file: string,
  parking: ReturnType<typeof timers>,
  fail: (error: unknown) => void,
) {
  const pending = new Map<string, Entry>();
  const here = key(file, ctx.location);
  const active = () => sites.get(here) === site;
  const activated = Promise.withResolvers<void>();
  const remote = () => [...sites.values()].find((s) => s.file === file && key(file, s.ctx.location) !== here)?.ctx;
  const forget = (entry: Entry) => {
    clearTimeout(entry.timer);
    if (pending.get(entry.info.sessionID) === entry) pending.delete(entry.info.sessionID);
  };
  const watch = (entry: Entry) => {
    const at = deadline(entry.ask.park);
    if (!active() || at === Infinity || pending.get(entry.info.sessionID) !== entry) return;
    entry.timer = setTimeout(
      () => {
        if (Date.now() < at) return watch(entry);
        void settle(entry).catch(fail);
      },
      Math.max(0, Math.min(at - Date.now(), 2_147_483_647)),
    );
  };
  const begin = async (session: Session) => {
    const { parkAsk, ...metadata } = session.metadata ?? {};
    if (!timestamped(parkAsk) || parkAsk.at >= (session.time.busy ?? 0)) return session;
    await ctx.session.update({ sessionID: session.id, metadata });
    return { ...session, metadata };
  };
  const remove = async (entry: Entry, settled = false) => {
    if (!active()) return;
    const { sessionID, id: formID } = entry.info;
    forget(entry);
    if (!entry.open && !settled) await ctx.session.form.cancel({ sessionID, formID }).catch(() => undefined);
    const session = await ctx.session.get({ sessionID });
    const { parkAsk, ...metadata } = session.metadata ?? {};
    if (isDeepStrictEqual(parkAsk, entry.ask)) await ctx.session.update({ sessionID, metadata });
  };
  const current = async (entry: Entry, adopting = false) => {
    const { sessionID } = entry.info;
    const before = await ctx.session.get({ sessionID });
    const review = { own: adopting ? entry.info : undefined, resume: entry.ask.park.resume };
    if (!(await available(ctx, file, before, review))) return;
    const session = entry.ask.version ? await ctx.session.get({ sessionID }) : before;
    if (
      !valid(session) ||
      session.time.busy !== entry.busy ||
      (entry.ask.by === sessionID && session.outcome !== "succeeded") ||
      session.location.directory !== entry.directory ||
      !isDeepStrictEqual(session.metadata?.parkAsk, entry.ask) ||
      !active() ||
      pending.get(sessionID) !== entry
    )
      return;
    return session;
  };
  const show = async (entry: Entry) => {
    if (!entry.open) return;
    const open = entry.open;
    delete entry.open;
    try {
      if (!(await current(entry)) || deadline(entry.ask.park) <= Date.now())
        throw new Error("session_park: the target changed before review");
      await open(entry.info);
    } catch (error) {
      await remove(entry);
      throw error;
    }
  };
  const offer = async (
    session: Session,
    park: Park,
    open: ReturnType<typeof opener>,
    idleOrTurn: true | { messageID: string },
  ) => {
    const sessionID = session.id;
    const self = sessionID === park.by && idleOrTurn !== true;
    const busy = session.time.busy;
    if (!open || (self && (!busy || busy <= (session.time.idle ?? -1))))
      throw new Error("session_park: no active turn for review");
    if (session.metadata?.parkAsk !== undefined || pending.has(sessionID))
      throw new Error("session_park: a Park decision is pending");
    if (!(await available(ctx, file, session, { offering: self ? busy : undefined, resume: park.resume })))
      throw new Error("session_park: leave active work, existing holds, open decisions and dismissals alone");
    if (self && !mailHeld(file, sessionID)) beforePark(file, sessionID, park.wake, { self: idleOrTurn.messageID });
    if (park.wake.kind === "blocked") await blocker(ctx, file, sessionID, park.wake.on);
    if (deadline(park) <= Date.now()) throw new Error("session_park: propose a future wake time");
    const ask = { form: Form.ID.create(), park, by: park.by, at: park.at, version: 2 } as const;
    const info = form(sessionID, ask);
    const location = place(sessionID, file);
    const owner = location && sites.get(key(file, location));
    if (!owner) throw new Error("session_park: the target location is unavailable");
    const fresh = await ctx.session.get({ sessionID });
    if (!valid(fresh) || fresh.time.busy !== busy || !isDeepStrictEqual(session.metadata, fresh.metadata))
      throw new Error("session_park: target changed before review");
    if (owner.pending.has(sessionID) || sites.get(key(file, location)) !== owner)
      throw new Error("session_park: target changed before review");
    const entry = { info, ask, busy, directory: session.location.directory, open, sequence: sequence(file, sessionID) };
    const release = protect(sessionID, "Park");
    owner.pending.set(sessionID, entry);
    try {
      await ctx.session.update({ sessionID, metadata: { ...session.metadata, parkAsk: ask } });
    } catch (error) {
      if (owner.pending.get(sessionID) === entry) owner.pending.delete(sessionID);
      throw error;
    } finally {
      release();
    }
    owner.watch(entry);
    if (!self) await owner.show(entry);
    const receipt = self
      ? "Queued Park for review. Give your final reply and end the turn."
      : "Sent Park for review in the target session.";
    return { output: { sessionID, receipt }, content: receipt, ...(self && { metadata: { handoff: "park" } }) };
  };

  type Reply = Extract<OpenCodeEvent, { type: "form.replied" | "form.cancelled" }>;
  const answer = async (entry: Entry, event?: Reply) => {
    const { sessionID, id: formID } = entry.info;
    if (!active() || pending.get(sessionID) !== entry) return;
    const other = event?.type === "form.cancelled" && !event.location ? remote() : undefined;
    let detail = await lookup(other ?? ctx, sessionID, formID);
    if (!event && deadline(entry.ask.park) <= Date.now()) {
      if (!detail) return remove(entry, true);
      if (detail.state.status === "pending") {
        try {
          await ctx.session.form.cancel({ sessionID, formID });
          return remove(entry, true);
        } catch (error) {
          detail = await lookup(ctx, sessionID, formID);
          if (!detail) return remove(entry, true);
          if (detail.state.status === "pending") throw error;
        }
      }
    }
    if (event?.type === "form.cancelled" && !event.location && !other) await Bun.sleep(10);
    for (let i = 0; i < 3 && detail?.state.status === "pending"; i++) {
      await Bun.sleep(10);
      detail = await lookup(other ?? ctx, sessionID, formID);
    }
    if (!active() || detail?.state.status === "pending") return;
    if (!detail) {
      forget(entry);
      await restore(sessionID);
      return;
    }
    try {
      const { state, ...info } = detail;
      const session = await current(entry);
      if (!session || !isDeepStrictEqual(info, entry.info)) return;
      if (
        event &&
        (event.type === "form.cancelled"
          ? state.status !== "cancelled"
          : state.status !== "answered" || !isDeepStrictEqual(event.data.answer, state.answer))
      )
        return;
      const value = state.status === "answered" ? state.answer.q0 : undefined;
      forget(entry);
      const suffix = entry.ask.version ? `:${formID}` : "";
      if (
        entry.ask.version &&
        state.status === "answered" &&
        (typeof value !== "string" || !value.trim() || Object.keys(state.answer).length !== 1)
      )
        return;
      if (value === `park${suffix}`) {
        if (deadline(entry.ask.park) <= Date.now()) return;
        try {
          return await parking.set(session, { ...entry.ask.park, at: Date.now() }, "confirmed");
        } catch (error) {
          if (!(error instanceof StoppedBlocker)) throw error;
          await ctx.session.synthetic({
            sessionID,
            text: `Not parked. ${error.message}`,
            description: "Not parked: blocking session stopped",
            metadata: { source: "park", state: "blocked", formID },
            resume: false,
          });
          return;
        }
      }
      const declined = value === `decline${suffix}`;
      if (!declined && typeof value === "string" && value.trim()) {
        const action = followup(entry.info, entry.ask.park.wake, value);
        if (!action) return;
        await ctx.session.synthetic({
          sessionID,
          text: action.text,
          description: action.description,
          metadata: { source: "park", state: action.state, formID },
          resume: true,
        });
        return;
      }
      const result = declined ? "declined" : "dismissed";
      const text = `Park ${result}. Do not offer this hold again without new user input.`;
      await ctx.session.synthetic({
        sessionID,
        text,
        description: `Park ${result}`,
        metadata: { source: "park", state: result, formID },
        resume: false,
      });
    } finally {
      await remove(entry, true);
    }
  };

  const confirm = async (
    sessionID: string,
    { park, receipt }: Awaited<ReturnType<typeof parking.set>>,
    formID?: string,
  ) => {
    await checkpoint(ctx, file, sessionID, park).catch(fail);
    await ctx.session.wait({ sessionID });
    const session = await ctx.session.get({ sessionID });
    if (parked(session.metadata)?.checkpoint !== park.checkpoint) return;
    await ctx.session.synthetic({
      sessionID,
      description: "Park confirmed",
      text: receipt,
      resume: false,
      metadata: { source: "park", state: "confirmed", ...(formID && { formID }) },
    });
  };

  const direct = async (session: Session, park: Parameters<typeof parking.set>[1]) => {
    const kept = await parking.set(session, park, "direct");
    void confirm(session.id, kept).catch(fail);
  };

  const settle = async (entry: Entry, event?: Reply) => {
    const { sessionID, id: formID } = entry.info;
    const release = protect(sessionID, "Park");
    try {
      const result = await parkWrite(sessionID, entry.ask.park.wake, () => answer(entry, event));
      if (!result) return;
      await confirm(sessionID, result, formID);
    } finally {
      release();
    }
  };

  const restore = async (sessionID: string) => {
    if (!active() || pending.has(sessionID)) return;
    const session = await ctx.session.get({ sessionID });
    const { parkAsk, ...metadata } = session.metadata ?? {};
    const stored = Option.getOrUndefined(decode(parkAsk));
    if (parkAsk === undefined || !active()) return;
    const location = place(sessionID, file);
    if (!location || key(file, location) !== here) return;
    const stale = async () => {
      if (!active()) return;
      const fresh = await ctx.session.get({ sessionID });
      if (!active() || !isDeepStrictEqual(fresh.metadata, session.metadata)) return;
      await ctx.session.update({ sessionID, metadata });
      if (!timestamped(parkAsk)) return;
      const formID = parkAsk.form;
      const api = ctx.session.form;
      const own = (await api.list({ sessionID })).some((item) => item.id === formID && item.metadata?.kind === "park");
      if (own) await api.cancel({ sessionID, formID }).catch(fail);
    };
    if (!stored) return stale();
    const { park, form: formID } = stored;
    const wake = Option.getOrUndefined(proposed(park.wake));
    if (
      !valid(session) ||
      !wake ||
      wake.kind === "wait" ||
      park.by !== stored.by ||
      park.at !== stored.at ||
      stored.at <= 0 ||
      stored.at > Date.now() ||
      stored.at < session.time.created ||
      stored.at < (session.time.busy ?? 0) ||
      opened(file, (db) => !!db.query(newer).get(sessionID, stored.at))
    )
      return stale();
    const detail = await lookup(ctx, sessionID, formID);
    if (!active()) return;
    if (!detail && deadline(park) <= Date.now()) return stale();
    const ask = detail ? stored : { ...stored, form: Form.ID.create() };
    let info: ReturnType<typeof form>;
    try {
      const { at, by, ...terms } = park;
      if (!isDeepStrictEqual(draft({ ...terms, wake }), terms)) return stale();
      const peer = wake.kind === "blocked" ? await blocker(ctx, file, sessionID, wake.on) : undefined;
      info = form(sessionID, ask, peer?.title);
    } catch {
      return stale();
    }
    const entry: Entry = {
      info,
      ask,
      busy: session.time.busy,
      directory: location.directory,
      sequence: sequence(file, sessionID),
    };
    if (!active()) return;
    if (detail) {
      const { state, ...found } = detail;
      if (!isDeepStrictEqual(found, info)) return stale();
    } else {
      const fresh = await ctx.session.get({ sessionID });
      if (!active() || !isDeepStrictEqual(fresh.metadata, session.metadata)) return;
      await ctx.session.update({ sessionID, metadata: { ...metadata, parkAsk: ask } });
    }
    pending.set(sessionID, entry);
    if (detail && detail.state.status !== "pending") {
      void settle(entry).catch(fail);
      return;
    }
    watch(entry);
    if (!detail) {
      entry.open = () => (remote() ?? ctx).session.form.create(info);
      if (sessionID === ask.by && (session.time.busy ?? 0) > (session.time.idle ?? 0)) return;
      return show(entry);
    }
    if (!(await current(entry, true))) return remove(entry);
  };

  const start = () => {
    for (const other of sites.values()) other.warming.delete(here);
    const rows = opened(file, (db) =>
      db.query<{ id: string; directory: string; workspaceID: string | null }, []>(saved).all(),
    );
    for (const row of rows) {
      const target = key(file, row);
      if (target === here) void serial(row.id, () => restore(row.id)).catch(fail);
      else if (!sites.has(target) && ![...sites.values()].some((other) => other.warming.has(target))) {
        site.warming.add(target);
        void ctx.session.form.list({ sessionID: row.id }).catch((error) => {
          site.warming.delete(target);
          fail(error);
        });
      }
    }
  };
  const receive = (event: OpenCodeEvent) => {
    if (event.type === "plugin.updated") {
      if (!event.location || key(file, event.location) === here) activated.resolve();
      return;
    }
    if (event.type === "location.shutdown") {
      if (event.location) {
        const target = key(file, event.location);
        site.warming.delete(target);
        if (target === here) close();
      }
      return;
    }
    if (!("sessionID" in event.data)) return;
    const { sessionID } = event.data;
    const entry = pending.get(sessionID);
    if (!entry) return;
    if (event.type !== "form.replied" && event.type !== "form.cancelled" && !follows(event, entry.sequence)) return;
    switch (event.type) {
      case "form.replied":
      case "form.cancelled":
        if (event.data.id === entry.info.id && !entry.open) void settle(entry, event).catch(fail);
        return;
      case "session.execution.succeeded":
        if (entry.open) void serial(sessionID, () => show(entry)).catch(fail);
        return;
      case "session.deleted":
        forget(entry);
        return;
      case "session.renamed":
        if (!tag(event.data.title)?.state && !tag(event.data.title)?.flags.includes("refusals")) return;
        break;
      case "session.metadata.updated":
        if (!event.data.metadata.closed && isDeepStrictEqual(event.data.metadata.parkAsk, entry.ask)) return;
        break;
      case "session.inbox.enqueued":
      case "session.execution.started":
      case "session.execution.failed":
      case "session.execution.interrupted":
      case "session.moved":
      case "session.archived":
      case "session.revert.staged":
        break;
      default:
        return;
    }
    forget(entry);
    void serial(sessionID, () => remove(entry)).catch(fail);
  };
  const site: Site = { ctx, file, pending, watch, show, activated: activated.promise, warming: new Set() };
  const close = () => {
    for (const entry of pending.values()) forget(entry);
    activated.resolve();
    if (active()) sites.delete(here);
  };
  sites.set(here, site);
  return { offer, direct, receive, close, begin, start };
}
