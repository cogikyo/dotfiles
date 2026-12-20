import type { Plugin } from "@opencode/plugin";
import { isDeepStrictEqual } from "node:util";
import { protect, reconsider } from "../mail/admission.ts";
import { current as receipts, opened } from "../mail/store.ts";
import { available } from "./ask.ts";
import { line, parked, proofName, waitInput, waitName, type Park } from "./park.ts";
import { hold, owns } from "./hold.ts";
import { accept, activeProof, blocker, cutoff, register, returned, settling, verified } from "./proof.ts";
import { active, eligible, standsBy } from "./roles.ts";
import type { build } from "./wake.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Draft = Awaited<ReturnType<typeof build>>;
type Admission = "direct" | "confirmed" | { handoff: string };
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
const stale = "Ignore this stale alarm. It authorizes nothing and needs no response.";

const routine = (row: string) => `${row}.type='synthetic' AND ${row}.data ->> '$.metadata.source'='mail'
  AND ${row}.data ->> '$.metadata.kind'='info' AND ${row}.data ->> '$.metadata.id'<>${row}.id
  AND ${row}.data ->> '$.metadata.urgent' IS NOT 1 AND ${row}.data ->> '$.metadata.replyTo' IS NULL
  AND ${row}.data ->> '$.metadata.completed' IS NOT 1`;

const inputs = `
  WITH anchor AS (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2)
  SELECT id, seq, CASE WHEN (type = 'user' OR data ->> '$.metadata.source' = 'automation')
    AND json_extract(data, '$.metadata.automation.name') IN (?3, ?4)
    THEN json_extract(data, '$.metadata.automation.id') END AS timer,
    type = 'user' AND json_extract(data, '$.metadata.automation') IS NULL
      AND json_type(data, '$.metadata.sessionOrigin') IS NULL AS human,
    CASE WHEN type='synthetic' AND data ->> '$.metadata.source'='mail-repeat' THEN
      EXISTS (SELECT 1 FROM session_message original WHERE original.session_id=?1
        AND original.id=session_message.data ->> '$.metadata.original'
        AND original.data ->> '$.metadata.id'=session_message.data ->> '$.metadata.receipt' AND ${routine("original")})
      ELSE ${routine("session_message")} END AS routine,
    CASE WHEN type = 'synthetic' AND json_type(data, '$.metadata.completed') = 'true'
      THEN json_extract(data, '$.metadata') END AS completion
  FROM session_message
  WHERE session_id = ?1 AND type IN ('user', 'synthetic')
    AND seq >= coalesce((SELECT seq FROM anchor), -1)
    AND NOT (type = 'synthetic' AND json_type(data, '$.metadata.source') IS NULL
      AND json_type(data, '$.metadata.instruction.paths') IS 'array')
    AND NOT (type = 'synthetic' AND json_extract(data, '$.metadata.source') IS 'question'
      AND coalesce(json_extract(data, '$.metadata.state'), '') IN ('check','restated'))
    AND NOT (type = 'synthetic' AND json_type(data, '$.metadata.automation') IS NOT NULL
      AND json_extract(data, '$.metadata.source') IN ('mail', 'mail-repeat'))
    AND NOT (type = 'synthetic' AND json_extract(data, '$.metadata.source') IS 'park'
      AND coalesce(json_extract(data, '$.metadata.state'), '') NOT IN ('change', 'recheck', 'continued'))
  ORDER BY seq DESC LIMIT iif(EXISTS (SELECT 1 FROM anchor), -1, 1)`;

const position = "SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2";

type Input = {
  id: string;
  seq: number;
  timer: string | null;
  human: number;
  routine: number | null;
  completion: string | null;
};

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
    : `Wait deadline reached (${lapses + 1}/3): ${park.why} · next: ${park.next}. Recheck only; no new approval.${lapses >= 2 ? " If still blocked, ask via `questions` with `wait: true` now." : ""}`;
  const notice = latest.timer && latest !== trigger ? `${stale}\n${reason}` : reason;
  return { waitInput: { id: latest.id, notice }, ...(!result && { lapsed: lapses + 1 }) };
}

export function timers(ctx: Plugin.Context, store: string, fail: (error: unknown) => void) {
  const experimental = ctx.experimental as typeof ctx.experimental & { automation: Automation };
  const read = (id: string, since: string | null = null) =>
    opened(store, (db) =>
      db.query<Input, [string, string | null, string, string]>(inputs).all(id, since, waitName, proofName),
    );

  const remove = async (id: string, park?: Park) => {
    if (!park) return;
    const { wake } = park;
    if (wake.kind === "blocked" && wake.request && wake.condition)
      receipts(store)?.abandon({ sessionID: id, at: park.at, condition: wake.condition }, wake.request);
    const automationID =
      park.wake.kind === "wait" && park.by === id ? park.wake.timer : activeProof(store, id, park.wake);
    if (automationID) await experimental.automation.delete({ automationID }).catch(fail);
  };

  const stop = async (session: Session) => {
    if (allowed(session)) return false;
    const current = parked(session.metadata);
    if (current?.wake.kind === "wait") {
      const { park, waitInput: anchor, lapsed, ...metadata } = session.metadata ?? {};
      await remove(session.id, current);
      await ctx.session.update({ sessionID: session.id, metadata });
    } else if (!eligible(session)) await remove(session.id, current);
    return true;
  };

  const write = async (session: Session, metadata: Session["metadata"], title?: string) => {
    const sessionID = session.id;
    const previous = parked(session.metadata);
    const next = parked(metadata);
    try {
      if (next || previous?.wake.kind === "blocked") {
        const fresh = await ctx.session.get({ sessionID });
        if (
          (next && !eligible(fresh)) ||
          (next?.wake.kind === "wait" && fresh.revert) ||
          (next?.wake.kind === "blocked" &&
            (fresh.title !== session.title ||
              fresh.time.busy !== session.time.busy ||
              !isDeepStrictEqual(fresh.location, session.location) ||
              !isDeepStrictEqual(fresh.revert, session.revert))) ||
          !isDeepStrictEqual(session.metadata, fresh.metadata)
        )
          throw new Error("session_park: session changed while scheduling; check its current state before parking");
      }
      await ctx.session.update({ sessionID, metadata, title });
    } catch (error) {
      if (next?.wake.kind === "wait") await remove(sessionID, next);
      throw error;
    }
    await remove(sessionID, previous).catch(fail);
  };

  const schedule = async (session: Session, draft: Draft, admission: Admission): Promise<Park> => {
    const { park: old, parkAsk, lapsed, waitInput: anchor, parkReturn, ...rest } = session.metadata ?? {};
    const { wake } = draft;
    if (wake.kind !== "wait") {
      if (!eligible(session)) throw new Error("session_park: cannot park a closed session");
      const previous = parked(session.metadata);
      if (
        wake.kind === "dependency" &&
        wake.automation &&
        previous?.wake.kind === "dependency" &&
        previous.wake.automation === wake.automation
      )
        throw new Error("session_park: use a new automation for a new park");
      const [input] = read(session.id);
      const accepted =
        typeof admission === "object"
          ? await accept(ctx, receipts(store), session, { by: draft.by, ...admission })
          : undefined;
      const review = { accepted, resume: draft.resume };
      const ready = async () => (await available(ctx, store, session, review)) && read(session.id)[0]?.id === input?.id;
      if (accepted && !(await ready()))
        throw new Error("session_park: leave active work, existing holds, open decisions and dismissals intact");
      const at = Math.max(draft.at, (previous?.at ?? 0) + 1);
      const park = {
        ...draft,
        at,
        wake: await register(ctx, store, session.id, { wake, at }),
        checkpoint: `msg_park_${session.id}_${crypto.randomUUID()}`,
      };
      try {
        if (wake.kind === "blocked" && admission !== "direct") {
          const peer = await blocker(ctx, store, session.id, wake.on);
          if ((accepted && !standsBy(active(peer))) || !(await ready()))
            throw new Error("session_park: the handoff or target changed before parking");
        }
        await write(session, {
          ...rest,
          park,
          ...(accepted && { parkHandoff: accepted }),
          ...(input && { waitInput: { id: input.id } }),
        });
      } catch (error) {
        if (park.wake.kind !== "blocked" || !park.wake.request || !park.wake.condition) throw error;
        const { request, condition } = park.wake;
        if (receipts(store)?.abandon({ sessionID: session.id, at, condition }, request)) throw error;
        const fresh = await ctx.session.get({ sessionID: session.id });
        if (!isDeepStrictEqual(parked(fresh.metadata), park))
          throw new Error("session_park: park save unconfirmed. Check parked before retrying; do not mail again.", {
            cause: error,
          });
      }
      if (park.wake.kind === "blocked") reconsider(park.wake.on);
      return park;
    }
    if (!allowed(session)) throw new Error("session_park: cannot schedule a wait on a closed session or a staged undo");
    const prior = parked(session.metadata)?.wake;
    if (old !== undefined && prior?.kind !== "wait")
      throw new Error("session_park: wait cannot replace a deliberate park");
    const lapses = prior?.kind === "wait" ? prior.lapses : typeof lapsed === "number" ? lapsed : 0;
    if (lapses >= 3)
      throw new Error(
        "session_park: three wait deadlines passed. If still blocked, ask Cullyn via `questions` with `wait: true` now.",
      );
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

  const set = async (session: Session, draft: Draft, admission: Admission) => {
    const release = protect(session.id);
    try {
      return await schedule(session, draft, admission);
    } finally {
      release();
    }
  };

  const clear = async (
    session: Session,
    options: { fork?: boolean; user?: string; title?: string; evidence?: string } = {},
  ) => {
    const { park, lapsed, waitInput: anchor, parkReturn, ...rest } = session.metadata ?? {};
    if (park === undefined && !options.fork) return;
    const inherited = options.fork && rest.parkHold !== undefined && !owns(session.id, rest.parkHold);
    if (
      park === undefined &&
      lapsed === undefined &&
      anchor === undefined &&
      parkReturn === undefined &&
      rest.parkHandoff === undefined &&
      !inherited
    )
      return;
    const current = parked(session.metadata);
    if (options.fork && current?.by === session.id) return;
    if (options.fork) delete rest.parkHandoff;
    if (inherited) delete rest.parkHold;
    if (waitInput(anchor) && options.user === anchor.id) return;
    if (current?.wake.kind === "wait" && current.by === session.id) {
      if (options.user) rest.waitInput = { id: options.user, notice: arrived(current) };
      else if (!options.title && current.wake.lapses > 0 && anchor) {
        rest.waitInput = anchor;
        rest.lapsed = current.wake.lapses;
      }
    } else if (current && !options.fork) {
      const handoff = cutoff(store, session);
      const user = options.user;
      const delivered =
        user && opened(store, (db) => db.query<{ seq: number }, [string, string]>(position).get(session.id, user));
      rest.parkHandoff = handoff;
      Object.assign(rest, hold(current, session.id, delivered ? delivered.seq - 1 : handoff.seq));
      if (options.user) rest.waitInput = { id: options.user, notice: returned(current, "user input") };
      else {
        const evidence = options.evidence?.trim();
        rest.parkReturn = returned(
          current,
          evidence ? `explicit unpark with evidence ${JSON.stringify(evidence)}` : "explicit unpark",
        );
        const [input] = read(session.id);
        if (input) rest.waitInput = { id: input.id };
      }
    }
    await write(session, rest, options.title);
  };

  const context = async (session: Session) => {
    const { park: _, waitInput: saved, lapsed, parkReturn, ...rest } = session.metadata ?? {};
    const park = parked(session.metadata);
    const anchor = waitInput(saved) ? saved : undefined;
    const batch = read(session.id, anchor?.id);
    const wake = park?.wake;
    const deadline =
      wake?.kind === "wait"
        ? batch.some((input) => input.id !== anchor?.id && input.timer === wake.timer)
        : !park && typeof lapsed === "number";
    const pending = deadline ? batch.filter((input) => !input.routine || input.id === anchor?.id) : batch;
    const latest = pending[0];
    if (
      !park &&
      anchor?.notice &&
      pending.at(-1)?.id !== anchor.id &&
      opened(store, (db) =>
        db.query("SELECT 1 FROM session_inbox WHERE session_id = ? AND id = ?").get(session.id, anchor.id),
      )
    )
      return "New input queued. Wait for delivery before resuming.";
    if (!park && latest && typeof parkReturn === "string" && latest.id !== anchor?.id) {
      await write(session, { ...rest, waitInput: { id: latest.id, notice: parkReturn } });
      return parkReturn;
    }
    if (!latest || latest.id === anchor?.id) return park ? line(park) : latest && anchor?.notice;
    const fresh = pending.filter(({ id }) => id !== anchor?.id);
    if (park && park.wake.kind !== "wait" && park.checkpoint?.startsWith(`msg_park_${session.id}_`)) {
      const human = fresh.filter((input) => input.human).map((input) => input.seq);
      const source = human.length ? "user input" : allowed(session) && verified(store, session.id, park, fresh);
      if (source === settling) return settling;
      if (!source) return [latest.timer && stale, line(park)].filter(Boolean).join("\n");
      const notice = returned(park, source);
      const handoff = cutoff(store, session);
      const seq = human.length ? Math.min(...human) - 1 : handoff.seq;
      await write(session, {
        ...rest,
        ...hold(park, session.id, seq),
        parkHandoff: handoff,
        waitInput: { id: latest.id, notice },
      });
      return notice;
    }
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
