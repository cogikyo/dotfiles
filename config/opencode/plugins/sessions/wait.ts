import type { Plugin } from "@opencode/plugin";
import { isDeepStrictEqual } from "node:util";
import { protect, reconsider } from "../mail/admission.ts";
import { beforePark } from "../mail/consumer.ts";
import { read as letter, routine } from "../mail/mail.ts";
import { current as receipts, opened } from "../mail/store.ts";
import { available } from "./ask.ts";
import { line, parked, proofName, reminder, timeName, waitInput, waitName, type Park, type Wake } from "./park.ts";
import { hold, owns } from "./hold.ts";
import { accept, activeProof, blocker, cutoff, register, returned, settling, verified } from "./proof.ts";
import { active, eligible, leads, standsBy, stayOpen } from "./roles.ts";
import type { Wake as Release } from "./unpark.ts";
import { serial } from "./writes.ts";
import type { build } from "./wake.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Draft = Awaited<ReturnType<typeof build>>;
type Admission = "direct" | "confirmed" | { self: string } | { handoff: string };
type Scheduled = { park: Park; receipt: string };

const prompt =
  "Automatic park alarm, not a user message. This authorizes nothing. Act only if the newest wait or park notice in this conversation matches it; otherwise ignore this alarm. Never restart jobs or repeat a request on this signal.";
const stale = "Ignore this stale alarm. It authorizes nothing and needs no response.";

const inputs = `
  WITH anchor AS (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2)
  SELECT id, seq, CASE WHEN (type = 'user' OR data ->> '$.metadata.source' = 'automation')
    AND json_extract(data, '$.metadata.automation.name') IN (?3, ?4, ?5)
    THEN json_extract(data, '$.metadata.automation.id') END AS timer,
    type = 'user' AND json_extract(data, '$.metadata.automation') IS NULL
      AND json_type(data, '$.metadata.sessionOrigin') IS NULL AS human,
    CASE iif(type='synthetic', data ->> '$.metadata.source', NULL) WHEN 'mail' THEN data -> '$.metadata'
      WHEN 'mail-repeat' THEN (SELECT original.data -> '$.metadata' FROM session_message original
        WHERE original.session_id=?1 AND original.type='synthetic'
          AND original.id=session_message.data ->> '$.metadata.original'
          AND original.data ->> '$.metadata.id'=session_message.data ->> '$.metadata.receipt') END AS letter,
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
      AND coalesce(json_extract(data, '$.metadata.state'), '') NOT IN ('change', 'recheck', 'continued', 'released'))
  ORDER BY seq DESC LIMIT iif(EXISTS (SELECT 1 FROM anchor), -1, 1)`;

const position = "SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2";
const aimed = `
  SELECT id, CASE status WHEN 'active' THEN next_due_at END AS due FROM automation
  WHERE name = ?1 AND session_id IS NULL AND action ->> '$.to.session' = ?2 ORDER BY id`;
const adoptable = `
  SELECT id FROM session_v2 WHERE parent_id IS NULL AND directory = ?1 AND workspace_id IS ?2 AND (?4 IS NULL OR id = ?4)
    AND (metadata ->> '$.park.wake.kind' IN ('time', 'soak') OR id IN (
      SELECT action ->> '$.to.session' FROM automation WHERE name = ?3 AND session_id IS NULL))`;

type Row = {
  id: string;
  seq: number;
  timer: string | null;
  human: number;
  letter: string | null;
  completion: string | null;
};
type Input = Omit<Row, "letter"> & { routine: boolean; joined: boolean };

function input({ letter: saved, ...row }: Row): Input {
  const mail = saved ? letter(JSON.parse(saved)) : undefined;
  return { ...row, routine: !!mail && routine(mail) && !mail.completed, joined: !!mail && mail.id !== row.id };
}

const timed = (wake?: Wake): wake is Extract<Wake, { kind: "time" | "soak" }> =>
  wake?.kind === "time" || wake?.kind === "soak";

const timerOf = (park?: Park) => (park && "timer" in park.wake ? park.wake.timer : undefined);

const owned = (id: string, park: Park) => !!park.checkpoint?.startsWith(`msg_park_${id}_`);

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

export function timers(
  ctx: Plugin.Context,
  store: string,
  fail: (error: unknown) => void,
  handBack?: (id: string, park: Park) => Promise<void>,
) {
  const read = (id: string, since: string | null = null) =>
    opened(store, (db) =>
      db
        .query<Row, [string, string | null, string, string, string]>(inputs)
        .all(id, since, waitName, proofName, timeName)
        .map(input),
    );

  const alarms = (id: string) =>
    opened(store, (db) => db.query<{ id: string; due: number | null }, [string, string]>(aimed).all(timeName, id));

  const drop = (automationID: string) => ctx.experimental.automation.delete({ automationID }).catch(fail);

  const sweep = async (id: string, keep?: string) => {
    for (const alarm of alarms(id)) if (alarm.id !== keep) await drop(alarm.id);
  };

  const remove = async (id: string, park?: Park, keep?: string) => {
    if (!park) return;
    const { wake } = park;
    if (wake.kind === "blocked" && wake.request && wake.condition)
      receipts(store)?.abandon({ sessionID: id, at: park.at, condition: wake.condition }, wake.request);
    if (timed(wake)) return sweep(id, keep);
    const automationID = wake.kind === "wait" && park.by === id ? wake.timer : activeProof(store, id, wake);
    if (automationID) await drop(automationID);
  };

  const alarm = async (session: Session, name: string, at: number) => {
    const { id } = await ctx.experimental.automation.create({
      directory: session.location.directory,
      name,
      trigger: { type: "at", at: new Date(Math.ceil(at)).toISOString() },
      action: { type: "prompt", prompt, to: { session: session.id } },
    });
    return id;
  };

  const arm = async (session: Session, wake: Wake): Promise<Wake> =>
    timed(wake) ? { ...wake, timer: await alarm(session, timeName, wake.at) } : wake;

  const stop = async (session: Session) => {
    if (allowed(session)) return false;
    const current = parked(session.metadata);
    if (current?.wake.kind === "wait") {
      const { park, waitInput: anchor, lapsed, ...metadata } = session.metadata ?? {};
      await remove(session.id, current);
      await ctx.session.update({ sessionID: session.id, metadata });
    } else if (!eligible(session)) {
      await remove(session.id, current);
      if (current && timed(current.wake) && current.wake.timer) {
        const { timer: _, ...wake } = current.wake;
        await ctx.session.update({
          sessionID: session.id,
          metadata: { ...session.metadata, park: { ...current, wake } },
        });
      }
    }
    return true;
  };

  const write = async (
    session: Session,
    metadata: Session["metadata"],
    { title, check }: { title?: string; check?: () => void } = {},
  ) => {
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
      check?.();
      await ctx.session.update({ sessionID, metadata, title });
    } catch (error) {
      const timer = timerOf(next);
      if (timer && timer !== timerOf(previous)) await remove(sessionID, next, timerOf(previous)).catch(fail);
      throw error;
    }
    await remove(sessionID, previous, timerOf(next)).catch(fail);
  };

  const schedule = async (session: Session, draft: Draft, admission: Admission): Promise<Scheduled> => {
    const { park: old, parkAsk, lapsed, waitInput: anchor, parkReturn, ...rest } = session.metadata ?? {};
    const { wake } = draft;
    if (wake.kind !== "wait") {
      if (!eligible(session)) throw new Error("session_park: cannot park a closed session");
      if (leads(session)) throw new Error(`session_park: ${stayOpen}`);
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
        typeof admission === "object" && "handoff" in admission
          ? await accept(ctx, receipts(store), session, { by: draft.by, ...admission })
          : undefined;
      const self = typeof admission === "object" && "self" in admission;
      const review = { accepted, resume: draft.resume, ...(self && { self, offering: session.time.busy }) };
      const ready = async () => (await available(ctx, store, session, review)) && read(session.id)[0]?.id === input?.id;
      if ((accepted || self) && !(await ready()))
        throw new Error("session_park: leave active work, existing holds, open decisions and dismissals intact");
      const check = self ? () => beforePark(store, session.id, wake, admission.self) : undefined;
      check?.();
      const at = Math.max(draft.at, (previous?.at ?? 0) + 1);
      const park = {
        ...draft,
        at,
        wake: await arm(session, await register(ctx, store, session.id, { wake, at })),
        checkpoint: `msg_park_${session.id}_${crypto.randomUUID()}`,
      };
      let receipt = line(park);
      try {
        if (wake.kind === "blocked") {
          const peer = await blocker(ctx, store, session.id, wake.on);
          if (admission !== "direct" && ((accepted && !standsBy(active(peer))) || !(await ready())))
            throw new Error("session_park: the handoff or target changed before parking");
          if (peer.metadata?.park !== undefined && parked(peer.metadata)?.wake.kind !== "wait")
            receipt += " The other session is parked too. It won't see this request until it unparks.";
        }
        const metadata = {
          ...rest,
          park,
          ...(accepted && { parkHandoff: accepted }),
          ...(input && { waitInput: { id: input.id } }),
        };
        await write(session, metadata, { check });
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
      return { park, receipt };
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
    const park = { ...draft, wake: { ...wake, timer: await alarm(session, waitName, wake.at), lapses } };
    await write(session, { ...rest, park, waitInput: { id: input.id } });
    return { park, receipt: line(park) };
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
    options: { fork?: boolean; user?: string; title?: string; evidence?: string; wake?: Release; self?: boolean } = {},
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
    let notice: string | undefined;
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
        notice = returned(
          current,
          evidence ? `explicit unpark with evidence ${JSON.stringify(evidence)}` : "explicit unpark",
        );
        const [input] = read(session.id);
        const reading = options.self && input;
        if (!reading) rest.parkReturn = notice;
        if (input) rest.waitInput = { id: input.id, ...(reading && { notice }) };
      }
    }
    if (options.wake) rest.parkWake = options.wake;
    await write(session, rest, { title: options.title });
    return notice;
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
    const pending = batch.filter(({ id, routine, joined }) => id === anchor?.id || !routine || !(deadline || joined));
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
    const real = pending.find(({ id, timer }) => id !== anchor?.id && !timer);
    if (!park && real && latest && typeof parkReturn === "string") {
      await write(session, { ...rest, waitInput: { id: latest.id, notice: parkReturn } });
      return parkReturn;
    }
    if (!latest || latest.id === anchor?.id) return park ? reminder(park) : latest && anchor?.notice;
    const fresh = pending.filter(({ id }) => id !== anchor?.id);
    if (park && park.wake.kind !== "wait" && owned(session.id, park)) {
      const human = fresh.filter((input) => input.human).map((input) => input.seq);
      const source = human.length ? "user input" : allowed(session) && verified(store, session.id, park, fresh);
      if (source === settling) return settling;
      if (!source) return [latest.timer && stale, reminder(park)].filter(Boolean).join("\n");
      const notice = returned(park, source);
      if (!human.length && park.resume) await handBack?.(session.id, park);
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
      return [latest.timer && stale, park && reminder(park)].filter(Boolean).join("\n");
    }
    if (await stop(session)) return latest.timer ? stale : undefined;
    if (park.by !== session.id) {
      await clear(session);
      return latest.timer ? stale : undefined;
    }
    const change = resolve(park, fresh);
    if (!change) return `${stale}\n${reminder(park)}`;
    if (change.lapsed) await handBack?.(session.id, park);
    await write(session, { ...rest, ...change });
    return change.waitInput.notice;
  };

  const reconcile = async (id: string) => {
    const session = await ctx.session.get({ sessionID: id });
    const park = parked(session.metadata);
    if (!park || !timed(park.wake) || !owned(id, park) || !eligible(session)) return sweep(id);
    const { wake } = park;
    if (wake.at <= Date.now()) return sweep(id, wake.timer);
    const due = alarms(id).filter((alarm) => alarm.due === Math.ceil(wake.at));
    const timer = (due.find((alarm) => alarm.id === wake.timer) ?? due[0])?.id;
    if (timer && timer === wake.timer) return sweep(id, timer);
    const armed = timer ? { ...wake, timer } : await arm(session, wake);
    await write(session, { ...session.metadata, park: { ...park, wake: armed } });
  };

  const adopt = async (location: { directory: string; workspaceID?: string | null }, only?: string) => {
    const rows = opened(store, (db) =>
      db
        .query<{ id: string }, [string, string | null, string, string | null]>(adoptable)
        .all(location.directory, location.workspaceID ?? null, timeName, only ?? null),
    );
    await Promise.all(rows.map(({ id }) => serial(id, () => reconcile(id)).catch(fail)));
  };

  return { set, clear, context, stop, adopt };
}
