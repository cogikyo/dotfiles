import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { QuestionID } from "../question/rpc.ts";
import { hiddenRoot } from "./choices.ts";
import { frozen, halts } from "./hold.ts";
import { inventory } from "./inventory.ts";
import { waiting } from "./quota.ts";
import { parked, type Park } from "./park.ts";
import { release } from "./proof.ts";
import { interrupted } from "./refill.ts";
import { missing } from "./request.ts";
import { active, eligible, kind, leads, roles } from "./roles.ts";
import type { api, Unpark } from "./rpc.ts";
import { retag, title } from "./tags.ts";
import { calls, resumable, type timers } from "./wait.ts";
import { serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Context = RpcCallContext<(typeof api)["methods"]["unpark"]>;

export const Wake = Schema.Struct({
  id: SessionMessage.ID,
  by: Schema.String,
  from: Schema.optional(Schema.String),
  parkedAt: Schema.Finite,
  held: Schema.Boolean,
  text: Schema.String,
  yields: Schema.optional(Schema.Boolean),
  quota: Schema.optional(Schema.Boolean),
  refill: Schema.optional(
    Schema.Struct({ quota: Schema.String, timer: Schema.String, offer: Schema.optional(QuestionID) }),
  ),
  at: Schema.optional(Schema.Finite),
});
export type Wake = typeof Wake.Type;

const valid = Schema.is(Wake);

const receipt = (table: "session_message" | "session_inbox", column: "data" | "payload") => `
  SELECT ${column} -> '$.metadata.held' AS held FROM ${table} WHERE session_id = ?1 AND type = 'synthetic'
    AND ${column} ->> '$.metadata.source' = 'park' AND ${column} ->> '$.metadata.state' = 'released'
    AND ${column} ->> '$.metadata.parkedAt' = ?2`;
const sent = `${receipt("session_message", "data")} UNION ALL ${receipt("session_inbox", "payload")} LIMIT 1`;
const unsent = `SELECT id FROM session_v2 WHERE parent_id IS NULL AND metadata ->> '$.parkWake.by' = id
  AND metadata -> '$.parkWake.refill' IS NULL`;

type Ending = { by: string; from?: string; why?: string; role?: string; own?: true; refill?: Wake["refill"] };
type Clear = { expectedAt?: number; evidence?: string; requested: () => boolean };

const notice = (park: Park, { by, why, role }: Ending) => {
  const reason = why ? ` Their reason: ${JSON.stringify(why)}.` : "";
  if (park.wake.kind === "wait")
    return `${by} ended this wait early: ${park.why} · next: ${park.next}.${reason} Recheck now. This grants no approval.`;
  const ended = role
    ? `${by} made this session ${role}, which ended its park.`
    : `${by} unparked this session.${reason}`;
  return `${ended} Follow the newest park notice in this conversation. This grants no approval.`;
};

const named = (session: Session) => {
  const role = active(session);
  return `${role ? roles[kind(role)].label : "Session"} "${retag(title(session), { flags: [] })}" (${session.id})`;
};

const locked = (held: boolean) =>
  held ? " Its workflow steps stay frozen until Cullyn's input or until he starts a workflow." : "";

export const pending = ({ id, metadata }: Pick<Session, "id" | "metadata">) => {
  const wake = metadata?.parkWake;
  return valid(wake) && wake.by === id ? wake : undefined;
};

export function releases(
  ctx: Plugin.Context,
  store: string,
  parking: ReturnType<typeof timers>,
  fail: (error: unknown) => void,
) {
  const load = (sessionID: string) =>
    ctx.session.get({ sessionID }).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
  const delivered = (id: string, parkedAt: number) =>
    opened(store, (db) => db.query<{ held: string }, [string, number]>(sent).get(id, parkedAt));

  const stopped = (session: Session) => !!opened(store, (db) => halts(db, session));

  const ready = (session: Session, wake: Wake) => {
    if (wake.refill) return interrupted(store, session, wake.refill.quota, wake.parkedAt);
    return !(wake.yields && stopped(session)) && (!wake.quota || (!session.revert && resumable(store, session)));
  };

  const visible = (...sessions: Session[]) => {
    const { roots } = inventory(store);
    return sessions.every(({ id }) => roots.has(id));
  };

  const finish = async (session: Session) => {
    const sessionID = session.id;
    const wake = pending(session);
    if (!wake) return;
    const { id, from, parkedAt, held, text } = wake;
    if (wake.refill) {
      await parking.retire(sessionID, wake.refill);
      session = await ctx.session.get({ sessionID });
      if (pending(session)?.id !== id) return;
    }
    const owed = eligible(session) && session.metadata?.park === undefined && !delivered(sessionID, parkedAt);
    if (owed && ready(session, wake)) {
      if (from && (hiddenRoot(store, from) || hiddenRoot(store, sessionID)))
        throw new Error("session_park: the park ended, but its wake is unsent, because one of the sessions is hidden");
      await ctx.session.synthetic({
        sessionID,
        id,
        text,
        description: "Unparked",
        metadata: { source: "park", state: "released", parkedAt, held, ...(wake.refill && { refill: true }) },
        resume: true,
      });
    }
    const { parkWake: _, ...metadata } = (await ctx.session.get({ sessionID })).metadata ?? {};
    await ctx.session.update({ sessionID, metadata });
  };

  const end = async (session: Session, parkedAt: number, ending: Ending) => {
    const sessionID = session.id;
    const { by, from, role, own, refill } = ending;
    const earlier = delivered(sessionID, parkedAt);
    if (earlier) return { held: earlier.held === "true" };
    const unfinished = pending(session);
    if (unfinished?.parkedAt === parkedAt) {
      await finish(session);
      return { held: unfinished.held };
    }
    const park = parked(session.metadata);
    if (!eligible(session) || park?.at !== parkedAt) return "is closed or no longer in that park";
    if (session.revert) return "has a staged undo";
    const held = frozen(store, session);
    const message = waiting(session)?.input.quota;
    const text = notice(park, ending) + (message ? calls(store, sessionID, message) : "");
    const id = SessionMessage.ID.create();
    const wake = {
      id,
      by: sessionID,
      from,
      parkedAt,
      held,
      text,
      yields: !own,
      at: Date.now(),
      ...(message && { quota: true }),
      ...(refill && { refill }),
    };
    const evidence = role ? `${by} made this session ${role}` : `${by} unparked it`;
    await parking.clear(session, { evidence: from ? undefined : evidence, wake });
    if (!refill) await finish(await ctx.session.get({ sessionID }));
    return { held };
  };

  const clear = async (caller: Session, session: Session, { expectedAt, evidence, requested }: Clear) => {
    if (waiting(session)) throw new Error("session_park: only Cullyn can end a usage wait early");
    const { id, metadata } = session;
    const peer = id !== caller.id;
    const lead = peer && leads(caller);
    if (lead && stopped(session))
      throw new Error(
        `session_park: Cullyn stopped ${id}, so it stays quiet until he writes, answers a card or starts a plan there. Nothing changed.`,
      );
    if (metadata?.park === undefined) {
      await finish(session);
      return;
    }
    const park = parked(metadata);
    const wake = park?.wake;
    const why = evidence?.trim();
    if ((peer || wake?.kind === "blocked" || expectedAt !== undefined) && (!park || expectedAt !== park.at))
      throw new Error("session_park: pass expectedAt from the current park; review it again before clearing");
    if (lead && park) {
      if (!why) throw new Error("session_park: give evidence that says why this park should end");
      if (!visible(caller, session)) throw new Error("session_park: release requires visible open roots");
      const ended = await end(session, park.at, { by: named(caller), from: caller.id, why });
      if (typeof ended === "string") throw new Error(`session_park: ${id} ${ended}`);
      return `Unparked session ${id} and woke it once with your reason.${locked(ended.held)}`;
    }
    if (peer && wake?.kind === "dependency" && wake.automation !== undefined)
      throw new Error(
        "session_park: only the owning session, an Owner or a PM can clear a script-backed dependency; repair alerts are not proof",
      );
    if (wake && ["blocked", "dependency", "check", "review"].includes(wake.kind) && !why)
      throw new Error(
        "session_park: give evidence of the exact result or Cullyn's explicit release; closure is not proof",
      );
    if (wake?.kind === "blocked") await release(ctx, store, caller, { id, wake, requested: requested() });
    const cleared = await parking.clear(session, { evidence, self: !peer });
    return (!peer && cleared) || `Unparked session ${id}`;
  };

  const assigned = async (sessionID: string, caller?: Session) => {
    const session = await ctx.session.get({ sessionID });
    const lead = leads(session) && active(session);
    if (!lead) return;
    if (session.metadata?.park === undefined) return finish(session);
    const park = parked(session.metadata);
    if (park?.wake.kind === "wait") return;
    const peer = caller?.id === sessionID ? undefined : caller;
    if (peer && !visible(peer, session))
      return "Its park stays, because both sessions must be open and visible to end it.";
    if (!park) return "Its park stays, because it can't be read.";
    if (stopped(session)) return "Its park stays, because Cullyn stopped it.";
    const by = peer ? named(peer) : caller ? "You" : "Cullyn";
    const ended = await end(session, park.at, {
      by,
      from: peer?.id,
      role: lead.role === "owner" ? "an Owner" : "a PM",
    });
    if (typeof ended === "string") return `Its park stays, because it ${ended}.`;
    return `Its park ended, and that woke it once.${locked(ended.held)}`;
  };

  const request = ({ sessionID, parkedAt }: Unpark, context: Context) => {
    const refuse = (type: "stale" | "child_session" | "refusals", why: string) =>
      context.error(type, `sessions: ${sessionID} ${why}`, { sessionID });
    return serial(sessionID, async () => {
      const session = await load(sessionID);
      if (!session) return refuse("stale", "no longer exists");
      if (session.parentID) return refuse("child_session", "is a child session; only roots park");
      if (inventory(store).hidden.has(sessionID))
        return refuse("refusals", "is hidden from agents by the refusals flag");
      if (parked(session.metadata)?.at === parkedAt && stopped(session))
        return context.error("stale", "This session is stopped. Reply there to resume it.", {
          sessionID,
          stopped: true,
        });
      const ended = await end(session, parkedAt, { by: "Cullyn", own: true });
      return typeof ended === "string" ? refuse("stale", ended) : ended;
    });
  };

  const adopt = async () => {
    const rows = opened(store, (db) => db.query<{ id: string }, []>(unsent).all());
    await Promise.all(
      rows.map(({ id }) => serial(id, async () => finish(await ctx.session.get({ sessionID: id }))).catch(fail)),
    );
  };

  return {
    request,
    clear,
    assigned,
    adopt,
    pending,
    finish,
    refilled: (session: Session, at: number, refill: NonNullable<Wake["refill"]>) =>
      end(session, at, { by: "Astra's quota refill", refill }),
    switched: (session: Session, at: number) => end(session, at, { by: "The model change" }),
  };
}
