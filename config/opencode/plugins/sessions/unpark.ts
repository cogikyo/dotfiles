import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { frozen } from "./hold.ts";
import { inventory } from "./inventory.ts";
import { parked, type Park } from "./park.ts";
import { missing } from "./request.ts";
import { eligible } from "./roles.ts";
import type { api, Unpark } from "./rpc.ts";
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

const notice = ({ why, next, wake }: Park) =>
  wake.kind === "wait"
    ? `Cullyn ended this wait early: ${why} · next: ${next}. Recheck now. This grants no approval.`
    : "Cullyn unparked this session. Follow the newest park notice in this conversation. This grants no approval.";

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

  const request = ({ sessionID, parkedAt }: Unpark, context: Context) => {
    const refuse = (type: "stale" | "child_session" | "refusals", why: string) =>
      context.error(type, `sessions: ${sessionID} ${why}`, { sessionID });
    return serial(sessionID, async () => {
      const session = await load(sessionID);
      if (!session) return refuse("stale", "no longer exists");
      if (session.parentID) return refuse("child_session", "is a child session; only roots park");
      if (inventory(store).hidden.has(sessionID))
        return refuse("refusals", "is hidden from agents by the refusals flag");
      const earlier = delivered(sessionID, parkedAt);
      if (earlier) return { held: earlier.held === "true" };
      const unfinished = pending(session);
      if (unfinished?.parkedAt === parkedAt) {
        await finish(session);
        return { held: unfinished.held };
      }
      const park = parked(session.metadata);
      if (!eligible(session) || park?.at !== parkedAt) return refuse("stale", "is closed or no longer in that park");
      if (session.revert) return refuse("stale", "has a staged undo");
      const held = frozen(store, session);
      const wake = { id: SessionMessage.ID.create(), by: sessionID, parkedAt, held, text: notice(park) };
      await parking.clear(session, { evidence: "Cullyn unparked it", wake });
      await finish(await ctx.session.get({ sessionID }));
      return { held };
    });
  };

  const adopt = async () => {
    const rows = opened(store, (db) => db.query<{ id: string }, []>(unsent).all());
    await Promise.all(
      rows.map(({ id }) => serial(id, async () => finish(await ctx.session.get({ sessionID: id }))).catch(fail)),
    );
  };

  return { request, adopt };
}
