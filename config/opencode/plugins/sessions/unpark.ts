import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { frozen, halts } from "./hold.ts";
import { inventory } from "./inventory.ts";
import { parked, type Park } from "./park.ts";
import { release } from "./proof.ts";
import { missing } from "./request.ts";
import { active, eligible, kind, leads, roles } from "./roles.ts";
import type { api, Unpark } from "./rpc.ts";
import { retag, title } from "./tags.ts";
import type { timers } from "./wait.ts";
import { serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Context = RpcCallContext<(typeof api)["methods"]["unpark"]>;

export const Wake = Schema.Struct({
  id: SessionMessage.ID,
  by: Schema.String,
  parkedAt: Schema.Finite,
  held: Schema.Boolean,
  text: Schema.String,
});
export type Wake = typeof Wake.Type;

const valid = Schema.is(Wake);

const receipt = (table: "session_message" | "session_inbox", column: "data" | "payload") => `
  SELECT ${column} -> '$.metadata.held' AS held FROM ${table} WHERE session_id = ?1 AND type = 'synthetic'
    AND ${column} ->> '$.metadata.source' = 'park' AND ${column} ->> '$.metadata.state' = 'released'
    AND ${column} ->> '$.metadata.parkedAt' = ?2`;
const sent = `${receipt("session_message", "data")} UNION ALL ${receipt("session_inbox", "payload")} LIMIT 1`;
const unsent = "SELECT id FROM session_v2 WHERE parent_id IS NULL AND metadata ->> '$.parkWake.by' = id";

type Ending = { by: string; why?: string };
type Clear = { expectedAt?: number; evidence?: string; requested: () => boolean };

const notice = (park: Park, { by, why }: Ending) => {
  const reason = why ? ` Their reason: ${JSON.stringify(why)}.` : "";
  return park.wake.kind === "wait"
    ? `${by} ended this wait early: ${park.why} · next: ${park.next}.${reason} Recheck now. This grants no approval.`
    : `${by} unparked this session.${reason} Follow the newest park notice in this conversation. This grants no approval.`;
};

const pending = ({ id, metadata }: Session) => {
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

  const finish = async (session: Session) => {
    const sessionID = session.id;
    const wake = pending(session);
    if (!wake) return;
    const { id, parkedAt, held, text } = wake;
    if (eligible(session) && session.metadata?.park === undefined && !delivered(sessionID, parkedAt))
      await ctx.session.synthetic({
        sessionID,
        id,
        text,
        description: "Unparked",
        metadata: { source: "park", state: "released", parkedAt, held },
        resume: true,
      });
    const { parkWake: _, ...metadata } = (await ctx.session.get({ sessionID })).metadata ?? {};
    await ctx.session.update({ sessionID, metadata });
  };

  const end = async (session: Session, parkedAt: number, ending: Ending) => {
    const sessionID = session.id;
    const { by, why } = ending;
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
    const wake = { id: SessionMessage.ID.create(), by: sessionID, parkedAt, held, text: notice(park, ending) };
    await parking.clear(session, { evidence: why ? `${by} ended it: ${why}` : `${by} unparked it`, wake });
    await finish(await ctx.session.get({ sessionID }));
    return { held };
  };

  const clear = async (caller: Session, session: Session, { expectedAt, evidence, requested }: Clear) => {
    const { id, metadata } = session;
    const peer = id !== caller.id;
    const lead = peer && leads(caller) && active(caller);
    if (lead && opened(store, (db) => halts(db, session)))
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
      const { roots } = inventory(store);
      if (!roots.has(id) || !roots.has(caller.id)) throw new Error("session_park: release requires visible open roots");
      const by = `${roles[kind(lead)].label} "${retag(title(caller), { flags: [] })}" (${caller.id})`;
      const ended = await end(session, park.at, { by, why });
      if (typeof ended === "string") throw new Error(`session_park: ${id} ${ended}`);
      const locked = ended.held
        ? " Its workflow steps stay frozen until Cullyn's input or until he starts a workflow."
        : "";
      return `Unparked session ${id} and woke it once with your reason.${locked}`;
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
    return (!peer && cleared?.notice) || `Unparked session ${id}`;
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
      const ended = await end(session, parkedAt, { by: "Cullyn" });
      return typeof ended === "string" ? refuse("stale", ended) : ended;
    });
  };

  const adopt = async () => {
    const rows = opened(store, (db) => db.query<{ id: string }, []>(unsent).all());
    await Promise.all(
      rows.map(({ id }) => serial(id, async () => finish(await ctx.session.get({ sessionID: id }))).catch(fail)),
    );
  };

  return { request, clear, adopt };
}
