import type { OpenCodeEvent } from "@opencode/client/promise";
import type { SessionApi } from "@opencode/client/promise/api";
import type { Plugin } from "@opencode/plugin";
import { Form } from "@opencode/schema/form";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { askedQuestion } from "../compact/guard.ts";
import { checkpoint } from "../compact/park.ts";
import { members } from "../done/state.ts";
import { opened, place } from "../mail/store.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { parse } from "../workflow/parse.ts";
import { ready } from "../workflow/state.ts";
import { Ask, edit, followup, form } from "./decision.ts";
import { waiting, type opener } from "./handoff.ts";
import { Asked, line, parked, Park } from "./park.ts";
import { blocker } from "./proof.ts";
import { eligible } from "./roles.ts";
import { tag } from "./tags.ts";
import type { timers } from "./wait.ts";
import { draft } from "./wake.ts";
import { serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
const timestamped = Schema.is(Schema.Struct({ form: Schema.String, at: Schema.Finite }));
const decode = Schema.decodeUnknownOption(Ask, { onExcessProperty: "error" });
const missing = Schema.is(Schema.Struct({ _tag: Schema.Literal("Form.NotFoundError") }));
const unavailable = Schema.is(Schema.Struct({ type: Schema.Literal("rpc.unavailable") }));
const proposed = Schema.decodeUnknownOption(Asked, { onExcessProperty: "error" });
type Entry = {
  info: Form.Info;
  ask: typeof Ask.Type;
  busy?: number;
  directory: string;
  open?: ReturnType<typeof opener>;
};
type Site = {
  ctx: Plugin.Context;
  file: string;
  pending: Map<string, Entry>;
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
    AND type IN ('user','synthetic','location-switched','compaction') LIMIT 1`;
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

function hasForms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & Pick<SessionApi, "form"> {
  return "form" in session;
}

function forms(ctx: Plugin.Context) {
  if (!hasForms(ctx.session)) throw new Error("session_park: session forms unavailable");
  return ctx.session.form;
}

function lookup(ctx: Plugin.Context, sessionID: string, formID: string) {
  return forms(ctx)
    .get({ sessionID, formID })
    .catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
}

const decision = `
  SELECT data ->> '$.metadata.state' AS state, data ->> '$.metadata.answers[0][0]' AS answer
  FROM session_message WHERE session_id = ?1 AND (
    (type = 'user' AND json_type(data, '$.metadata.automation') IS NULL)
    OR (type = 'synthetic' AND data ->> '$.metadata.source' IN ('question','park')
      AND data ->> '$.metadata.state' IN ('answered','declined','dismissed','continued')))
  ORDER BY seq DESC LIMIT 1`;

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

async function available(ctx: Plugin.Context, file: string, session: Session, offering?: number, own?: Form.Info) {
  if (!valid(session)) return false;
  const sessionID = session.id;
  const location = place(sessionID, file);
  if (!location || session.location.directory !== location.directory) return false;
  const pending = await forms(ctx).list({ sessionID });
  if (pending.some((item) => !isDeepStrictEqual(item, own)) || (await waiting(location, sessionID))) return false;
  const state = () => ctx.rpc(workflow).state({ sessionID });
  const { flow } = await state().catch(async (error: unknown) => {
    const site = sites.get(key(file, ctx.location));
    if (!site || !unavailable(error)) throw error;
    await Promise.race([site.activated, Bun.sleep(5000)]);
    return state();
  });
  if (flow) {
    const { steps, errors } = parse(flow.source);
    const open = ready(flow, steps);
    if (
      flow.status !== "active" ||
      errors.length ||
      steps.some((step) => step.owner.kind === "you" && open.includes(step.n))
    )
      return false;
  }
  const last = opened(file, (db) =>
    db.query<{ state: string | null; answer: string | null }, [string]>(decision).get(sessionID),
  );
  if (
    last?.state === "declined" ||
    last?.state === "dismissed" ||
    last?.state === "continued" ||
    /^keep open(?: \(recommended\))?$/iu.test(last?.answer ?? "")
  )
    return false;
  const tree = members(file, sessionID, offering);
  return (
    tree.some((member) => member.id === sessionID && member.busy === (session.time.busy ?? null)) &&
    !tree.some((member) => member.active)
  );
}

export function proposals(
  ctx: Plugin.Context,
  file: string,
  parking: ReturnType<typeof timers>,
  fail: (error: unknown) => void,
) {
  const pending = new Map<string, Entry>();
  const here = hasForms(ctx.session) ? key(file, ctx.location) : undefined;
  const active = () => here !== undefined && sites.get(here) === site;
  const activated = Promise.withResolvers<void>();
  const remote = () => [...sites.values()].find((s) => s.file === file && key(file, s.ctx.location) !== here)?.ctx;
  const begin = async (session: Session) => {
    const { parkAsk, ...metadata } = session.metadata ?? {};
    if (!timestamped(parkAsk) || parkAsk.at >= (session.time.busy ?? 0)) return session;
    await ctx.session.update({ sessionID: session.id, metadata });
    return { ...session, metadata };
  };
  const remove = async (entry: Entry, settled = false) => {
    if (!active()) return;
    const { sessionID, id: formID } = entry.info;
    if (pending.get(sessionID) === entry) pending.delete(sessionID);
    if (!entry.open && !settled)
      await forms(ctx)
        .cancel({ sessionID, formID })
        .catch(() => undefined);
    const session = await ctx.session.get({ sessionID });
    const { parkAsk, ...metadata } = session.metadata ?? {};
    if (isDeepStrictEqual(parkAsk, entry.ask)) await ctx.session.update({ sessionID, metadata });
  };
  const current = async (entry: Entry, adopting = false) => {
    const { sessionID } = entry.info;
    const before = await ctx.session.get({ sessionID });
    if (!(await available(ctx, file, before, undefined, adopting ? entry.info : undefined))) return;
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
    const { wake } = entry.ask.park;
    if ((wake.kind === "soak" || wake.kind === "time") && wake.at <= Date.now()) return;
    return session;
  };
  const show = async (entry: Entry) => {
    if (!entry.open) return;
    const open = entry.open;
    delete entry.open;
    try {
      if (!(await current(entry))) throw new Error("session_park: the target changed before review");
      await open(entry.info);
    } catch (error) {
      await remove(entry);
      throw error;
    }
  };
  const offer = async (session: Session, park: Park, open: ReturnType<typeof opener>) => {
    const sessionID = session.id;
    const self = sessionID === park.by;
    const busy = session.time.busy;
    if (!open || (self && (!busy || busy <= (session.time.idle ?? -1))))
      throw new Error("session_park: no active turn for review");
    if (session.metadata?.parkAsk !== undefined || pending.has(sessionID))
      throw new Error("session_park: a Park decision is pending");
    if (
      !(await available(ctx, file, session, self ? busy : undefined)) ||
      (self && askedQuestion(await ctx.session.context({ sessionID })))
    )
      throw new Error("session_park: leave active work, existing holds, open decisions and dismissals alone");
    if (park.wake.kind === "blocked") await blocker(ctx, sessionID, park.wake.on);
    const ask = { form: Form.ID.create(), park, by: park.by, at: park.at, version: 2 } as const;
    const info = form(sessionID, ask);
    const location = place(sessionID, file);
    const owner = location && sites.get(key(file, location));
    if (!owner) throw new Error("session_park: the target location is unavailable");
    const fresh = await ctx.session.get({ sessionID });
    if (!valid(fresh) || fresh.time.busy !== busy || !isDeepStrictEqual(session.metadata, fresh.metadata))
      throw new Error("session_park: target changed before review");
    const entry = { info, ask, busy, directory: session.location.directory, open };
    owner.pending.set(sessionID, entry);
    try {
      await ctx.session.update({ sessionID, metadata: { ...session.metadata, parkAsk: ask } });
    } catch (error) {
      owner.pending.delete(sessionID);
      throw error;
    }
    if (!self) await owner.show(entry);
    const receipt = self
      ? "Queued Park for review. Give your final reply and end the turn."
      : "Sent Park for review in the target session.";
    return { output: { sessionID, receipt }, content: receipt, ...(self && { metadata: { handoff: "park" } }) };
  };

  type Reply = Extract<OpenCodeEvent, { type: "form.replied" | "form.cancelled" }>;
  const answer = async (entry: Entry, event?: Reply) => {
    const { sessionID, id: formID } = entry.info;
    if (pending.get(sessionID) !== entry) return;
    const other = event?.type === "form.cancelled" && !event.location ? remote() : undefined;
    let detail = await lookup(other ?? ctx, sessionID, formID);
    if (event?.type === "form.cancelled" && !event.location && !other) await Bun.sleep(10);
    for (let i = 0; i < 3 && detail?.state.status === "pending"; i++) {
      await Bun.sleep(10);
      detail = await lookup(other ?? ctx, sessionID, formID);
    }
    if (!active() || detail?.state.status === "pending") return;
    if (!detail) {
      pending.delete(sessionID);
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
      pending.delete(sessionID);
      const suffix = entry.ask.version ? `:${formID}` : "";
      if (
        entry.ask.version &&
        state.status === "answered" &&
        (typeof value !== "string" || !value.trim() || Object.keys(state.answer).length !== 1)
      )
        return;
      if (value === `park${suffix}`) return await parking.set(session, { ...entry.ask.park, at: Date.now() });
      const declined = value === `decline${suffix}`;
      if (!declined && typeof value === "string" && value.trim()) {
        if (!entry.ask.version) return edit(entry.info, entry.ask.park.wake, value);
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

  const settle = async (entry: Entry, event?: Reply) => {
    const { sessionID, id: formID } = entry.info;
    const result = await serial(sessionID, () => answer(entry, event));
    if (!result) return;
    if (typeof result === "string") {
      await ctx.session.prompt({ sessionID, text: result, metadata: { origin: "park" }, delivery: "queue" });
      return;
    }
    await checkpoint(ctx, file, sessionID, result).catch(fail);
    await ctx.session.wait({ sessionID });
    const session = await ctx.session.get({ sessionID });
    if (parked(session.metadata)?.checkpoint !== result.checkpoint) return;
    await ctx.session.synthetic({
      sessionID,
      description: "Park confirmed",
      text: line(result),
      resume: false,
      metadata: { source: "park", state: "confirmed", formID },
    });
  };

  const restore = async (sessionID: string) => {
    if (!active() || pending.has(sessionID)) return;
    const session = await ctx.session.get({ sessionID });
    const { parkAsk, ...metadata } = session.metadata ?? {};
    const ask = Option.getOrUndefined(decode(parkAsk));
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
      const api = forms(ctx);
      const own = (await api.list({ sessionID })).some((item) => item.id === formID && item.metadata?.kind === "park");
      if (own) await api.cancel({ sessionID, formID }).catch(fail);
    };
    if (!ask) return stale();
    const { park, form: formID } = ask;
    const wake = Option.getOrUndefined(proposed(park.wake));
    if (
      !valid(session) ||
      !wake ||
      wake.kind === "wait" ||
      park.by !== ask.by ||
      park.at !== ask.at ||
      ask.at <= 0 ||
      ask.at > Date.now() ||
      ask.at < session.time.created ||
      ask.at < (session.time.busy ?? 0) ||
      opened(file, (db) => !!db.query(newer).get(sessionID, ask.at))
    )
      return stale();
    let info: ReturnType<typeof form>;
    try {
      const { at, by, ...terms } = park;
      if (!isDeepStrictEqual(draft({ ...terms, wake }), terms)) return stale();
      const peer = wake.kind === "blocked" ? await blocker(ctx, sessionID, wake.on) : undefined;
      info = form(sessionID, ask, peer?.title);
    } catch {
      return stale();
    }
    const entry: Entry = { info, ask, busy: session.time.busy, directory: location.directory };
    const detail = await lookup(ctx, sessionID, formID);
    if (!active()) return;
    if (detail) {
      const { state, ...found } = detail;
      if (!isDeepStrictEqual(found, info)) return stale();
    }
    pending.set(sessionID, entry);
    if (detail && detail.state.status !== "pending") {
      void settle(entry).catch(fail);
      return;
    }
    if (!detail && sessionID === ask.by && (session.time.busy ?? 0) > (session.time.idle ?? 0)) {
      entry.open = () => forms(remote() ?? ctx).create(info);
      return;
    }
    if (!(await current(entry, true))) return remove(entry, !detail);
    if (!detail) await forms(remote() ?? ctx).create(info);
  };

  const start = () => {
    if (here === undefined) return;
    for (const other of sites.values()) other.warming.delete(here);
    const rows = opened(file, (db) =>
      db.query<{ id: string; directory: string; workspaceID: string | null }, []>(saved).all(),
    );
    for (const row of rows) {
      const target = key(file, row);
      if (target === here) void serial(row.id, () => restore(row.id)).catch(fail);
      else if (!sites.has(target) && ![...sites.values()].some((other) => other.warming.has(target))) {
        site.warming.add(target);
        void forms(ctx)
          .list({ sessionID: row.id })
          .catch((error) => {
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
    switch (event.type) {
      case "form.replied":
      case "form.cancelled":
        if (event.data.id === entry.info.id && !entry.open) void settle(entry, event).catch(fail);
        return;
      case "session.execution.succeeded":
        if (entry.open) void serial(sessionID, () => show(entry)).catch(fail);
        return;
      case "session.deleted":
        pending.delete(sessionID);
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
    pending.delete(sessionID);
    void serial(sessionID, () => remove(entry)).catch(fail);
  };
  const site: Site = { ctx, file, pending, show, activated: activated.promise, warming: new Set() };
  const close = () => {
    pending.clear();
    activated.resolve();
    if (here !== undefined && active()) sites.delete(here);
  };
  if (here !== undefined) sites.set(here, site);
  return { offer, receive, close, begin, start };
}
