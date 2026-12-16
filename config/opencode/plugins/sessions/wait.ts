import type { Plugin } from "@opencode/plugin";
import { isDeepStrictEqual } from "node:util";
import { opened } from "../mail/store.ts";
import { line, parked, waitInput, waitName, type Park } from "./park.ts";
import { eligible } from "./roles.ts";
import type { build } from "./wake.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Draft = Awaited<ReturnType<typeof build>>;
type Automation = {
  create(input: {
    directory: string;
    name: string;
    trigger: { type: "at"; at: string };
    action: { type: "prompt"; prompt: string; to: { session: string } };
  }): Promise<{ id: string }>;
  delete(input: { automationID: string }): Promise<void>;
};

const prompt =
  "Automatic wait recheck, not a user message. This authorizes nothing. Only recheck on a matching deadline notice in system context; otherwise ignore this alarm. Never restart jobs or repeat a request on this signal.";
const stale = "Ignore this stale wait alarm. It authorizes nothing and needs no response.";

const inputs = `
  WITH anchor AS (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2)
  SELECT id, CASE WHEN json_extract(data, '$.metadata.automation.name') = ?3
    THEN json_extract(data, '$.metadata.automation.id') END AS timer
  FROM session_message
  WHERE session_id = ?1 AND type IN ('user', 'synthetic')
    AND seq >= coalesce((SELECT seq FROM anchor), -1)
    AND NOT (type = 'synthetic' AND json_type(data, '$.metadata.source') IS NULL
      AND json_type(data, '$.metadata.instruction.paths') IS 'array')
    AND NOT (type = 'synthetic' AND json_extract(data, '$.metadata.source') IS 'question'
      AND json_extract(data, '$.metadata.state') IS 'check')
  ORDER BY seq DESC LIMIT iif(EXISTS (SELECT 1 FROM anchor), -1, 1)`;

type Input = { id: string; timer: string | null };

const allowed = (session: Session) => eligible(session) && !session.revert;

const arrived = (park: Park) =>
  `Wait result arrived: ${park.why} · next: ${park.next}. Check the new input first. This notice authorizes nothing.`;

function resolve(park: Park, fresh: Input[]) {
  if (park.wake.kind !== "wait") return;
  const { timer, lapses } = park.wake;
  const result = fresh.find((input) => !input.timer);
  const trigger = result ?? fresh.find((input) => input.timer === timer);
  if (!trigger) return;
  const latest = fresh[0];
  const reason = result
    ? arrived(park)
    : `Wait deadline reached (${lapses + 1}/3): ${park.why} · next: ${park.next}. Recheck only; no new approval.${lapses >= 2 ? " If still blocked, ask via `question` now." : ""}`;
  const notice = latest.timer && latest !== trigger ? `${stale}\n${reason}` : reason;
  return { waitInput: { id: latest.id, notice }, ...(!result && { lapsed: lapses + 1 }) };
}

export function timers(ctx: Plugin.Context, store: string, fail: (error: unknown) => void) {
  const experimental = ctx.experimental as typeof ctx.experimental & { automation: Automation };
  const read = (id: string, since: string | null = null) =>
    opened(store, (db) => db.query<Input, [string, string | null, string]>(inputs).all(id, since, waitName));

  const remove = async (id: string, park?: Park) => {
    if (park?.wake.kind === "wait" && park.by === id)
      await experimental.automation.delete({ automationID: park.wake.timer }).catch(fail);
  };

  const stop = async (session: Session) => {
    if (allowed(session)) return false;
    const current = parked(session.metadata);
    if (current?.wake.kind === "wait") {
      const { park, waitInput: anchor, lapsed, ...metadata } = session.metadata ?? {};
      await remove(session.id, current);
      await ctx.session.update({ sessionID: session.id, metadata });
    }
    return true;
  };

  const write = async (session: Session, metadata: Session["metadata"], title?: string) => {
    const sessionID = session.id;
    const previous = parked(session.metadata);
    const next = parked(metadata);
    try {
      if (next?.wake.kind === "wait") {
        const fresh = await ctx.session.get({ sessionID });
        if (!allowed(fresh) || !isDeepStrictEqual(session.metadata, fresh.metadata))
          throw new Error("session_park: session changed while scheduling; check its current state before waiting");
      }
      await ctx.session.update({ sessionID, metadata, title });
    } catch (error) {
      await remove(sessionID, next);
      throw error;
    }
    await remove(sessionID, previous);
  };

  const set = async (session: Session, draft: Draft): Promise<Park> => {
    const { park: old, lapsed, waitInput: anchor, ...rest } = session.metadata ?? {};
    const { wake } = draft;
    if (wake.kind !== "wait") {
      const park = { ...draft, wake };
      await write(session, { ...rest, park });
      return park;
    }
    if (!allowed(session)) throw new Error("session_park: cannot schedule a wait on a closed session or a staged undo");
    const prior = parked(session.metadata)?.wake;
    if (old !== undefined && prior?.kind !== "wait")
      throw new Error("session_park: wait cannot replace a deliberate park");
    const lapses = prior?.kind === "wait" ? prior.lapses : typeof lapsed === "number" ? lapsed : 0;
    if (lapses >= 3)
      throw new Error("session_park: three wait deadlines passed. If still blocked, ask Cullyn via `question` now.");
    const [input] = read(session.id);
    if (!input || (input.timer && !(waitInput(anchor) && anchor.id === input.id)))
      throw new Error("session_park: cannot start a wait without current input or from a stale alarm");
    const { id: timer } = await experimental.automation.create({
      directory: session.location.directory,
      name: waitName,
      trigger: { type: "at", at: new Date(wake.at).toISOString() },
      action: { type: "prompt", prompt, to: { session: session.id } },
    });
    const park = { ...draft, wake: { ...wake, timer, lapses } };
    await write(session, { ...rest, park, waitInput: { id: input.id } });
    return park;
  };

  const clear = async (session: Session, options: { fork?: boolean; user?: string; title?: string } = {}) => {
    const { park, lapsed, waitInput: anchor, ...rest } = session.metadata ?? {};
    if (park === undefined && !options.fork) return;
    if (park === undefined && lapsed === undefined && anchor === undefined) return;
    const current = parked(session.metadata);
    if (options.fork && current?.by === session.id) return;
    if (current?.wake.kind === "wait" && current.by === session.id) {
      if (waitInput(anchor) && options.user === anchor.id) return;
      if (options.user) rest.waitInput = { id: options.user, notice: arrived(current) };
      else if (!options.title && current.wake.lapses > 0 && anchor) {
        rest.waitInput = anchor;
        rest.lapsed = current.wake.lapses;
      }
    }
    await write(session, rest, options.title);
  };

  const context = async (session: Session) => {
    const { park: _, waitInput: saved, lapsed, ...rest } = session.metadata ?? {};
    const park = parked(session.metadata);
    const anchor = waitInput(saved) ? saved : undefined;
    const pending = read(session.id, anchor?.id);
    const latest = pending[0];
    if (!latest || latest.id === anchor?.id) return park ? line(park) : latest && anchor?.notice;
    const fresh = pending.filter(({ id }) => id !== anchor?.id);
    if (park?.wake.kind !== "wait") {
      if (anchor && fresh.some((input) => !input.timer)) await write(session, park ? { ...rest, park } : rest);
      return [latest.timer && stale, park && line(park)].filter(Boolean).join("\n");
    }
    if (await stop(session)) return latest.timer ? stale : undefined;
    if (park.by !== session.id) {
      await clear(session);
      return latest.timer ? stale : undefined;
    }
    const change = resolve(park, fresh);
    if (!change) return `${stale}\n${line(park)}`;
    await write(session, { ...rest, ...change });
    return change.waitInput.notice;
  };

  return { set, clear, context, stop };
}
