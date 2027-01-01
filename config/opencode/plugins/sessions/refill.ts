import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { refills } from "../openai/pool.ts";
import { Question } from "../question/ledger.ts";
import { serial as card } from "../question/store.ts";
import { busy, hiddenRoot } from "./choices.ts";
import { astra } from "./picks.ts";
import { cooling, waiting } from "./quota.ts";
import { eligible } from "./roles.ts";
import { limit } from "./rpc.ts";
import { namespace } from "./snooze/key.ts";
import type { releases } from "./unpark.ts";
import { resumable } from "./wait.ts";
import { serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Proof = Awaited<ReturnType<typeof refills>>;
const model = { providerID: astra.providerID, id: astra.modelID };
const isAstra = (pick: Session["model"]) => pick?.providerID === model.providerID && pick.id === model.id;

const failed = `
  SELECT a.data ->> '$.error.type' AS type, s.metadata,
    (SELECT iif(type='synthetic' AND data ->> '$.metadata.source'='park' AND data ->> '$.metadata.refill', NULL, id)
      FROM session_message WHERE session_id=?1 AND seq<a.seq AND type IN ('user','synthetic','idle')
      ORDER BY seq DESC LIMIT 1) AS input
  FROM session_message a JOIN session_v2 s ON s.id=a.session_id
  WHERE a.session_id=?1 AND a.id=?2 AND a.type='assistant' AND a.data ->> '$.agent'='collab'
    AND a.data ->> '$.model.providerID'=?3 AND a.data ->> '$.model.id'=?4
    AND s.time_suspended IS NULL AND s.idle_outcome='failed' AND s.time_idle<=?5
    AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id=?1)
    AND NOT EXISTS (SELECT 1 FROM session_v2 WHERE parent_id=?1 AND time_suspended IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND seq>a.seq AND type NOT IN ('idle','model-switched'))
    AND EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND seq>a.seq AND type='idle'
      AND data ->> '$.error.type'=a.data ->> '$.error.type' AND time_created<=?5)`;

function failedRoot(session: Session) {
  if (
    !eligible(session) ||
    session.revert ||
    session.metadata?.automation !== undefined ||
    session.id.startsWith("ses_aut_")
  )
    return false;
  return !!session.model && session.outcome === "failed" && !busy(session) && (session.agent ?? "collab") === "collab";
}

export function interrupted(store: string, session: Session, quota: string, at: number) {
  if (!failedRoot(session)) return false;
  const error = opened(store, (db) =>
    db
      .query<{ type: string; input: string | null; metadata: string }, [string, string, string, string, number]>(failed)
      .get(session.id, quota, astra.providerID, astra.modelID, at),
  );
  if (!error || !limit(error)) return false;
  const wait = waiting(session);
  if (wait && (wait.input.id !== error.input || !isDeepStrictEqual(session.metadata, JSON.parse(error.metadata))))
    return false;
  return !hiddenRoot(store, session.id) && resumable(store, session);
}

function unanswered(store: string, sessionID: string, id: string, quota: string) {
  const row = opened(store, (db) =>
    db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?").get(`${namespace("question")}q/${id}`),
  );
  if (!row) return;
  const saved: unknown = JSON.parse(row.value);
  return (
    Schema.is(Question)(saved) &&
    saved.id === id &&
    saved.asker === sessionID &&
    saved.root === sessionID &&
    "quota" in saved.call &&
    saved.call.messageID === quota &&
    saved.state === "open" &&
    !saved.settled
  );
}

function ticket(session: { id: string; metadata?: Session["metadata"] }) {
  const wait = waiting(session);
  if (!wait?.park.resume || wait.park.wake.kind !== "wait" || session.metadata?.parkWake !== undefined) return;
  const { timer, at } = wait.park.wake;
  const { id, reset, quota, offer } = wait.input;
  if (timer && reset && at === reset + 60_000) return { id, at: wait.park.at, reset, quota, timer, offer: offer?.id };
}
type Ticket = NonNullable<ReturnType<typeof ticket>>;

function refilled(proof: Proof, wait: Ticket) {
  const sampled = proof(wait.at, wait.reset);
  return sampled && !cooling(model, wait.at, sampled);
}

const key = Symbol.for("opencode.sessions.refills");
type Site = {
  adopted?: boolean;
  pending: Map<string, Ticket>;
  retry: Map<string, number>;
  workers: Set<() => void>;
  timer?: ReturnType<typeof setTimeout>;
  reading?: ReturnType<typeof refills>;
};
const host = globalThis as typeof globalThis & { [key]?: Map<string, Site> };
const sites = (host[key] ??= new Map());

const outstanding = `
  SELECT id, metadata FROM session_v2 WHERE parent_id IS NULL AND (
    (metadata ->> '$.park.wake.kind'='wait' AND metadata ->> '$.waitInput.quota' IS NOT NULL
      AND metadata ->> '$.waitInput.reset' IS NOT NULL)
    OR (metadata ->> '$.parkWake.by'=id AND metadata -> '$.parkWake.refill' IS NOT NULL))`;

export function watch(
  store: string,
  ctx: Plugin.Context,
  unparks: ReturnType<typeof releases>,
  fail: (error: unknown) => void,
) {
  const site = sites.getOrInsertComputed(store, (): Site => ({
    pending: new Map(),
    retry: new Map(),
    workers: new Set(),
  }));
  const { pending, retry, workers } = site;
  const track = (id: string, metadata?: Session["metadata"], due = Date.now() + 60_000) => {
    const wait = ticket({ id, metadata });
    if (wait) pending.set(id, wait);
    else pending.delete(id);
    if (unparks.pending({ id, metadata })?.refill) retry.getOrInsert(id, due);
    else retry.delete(id);
    return wait;
  };
  const finish = async (sessionID: string) => {
    retry.set(sessionID, Infinity);
    try {
      const session = await ctx.session.get({ sessionID });
      if (unparks.pending(session)?.refill) await unparks.finish(session);
      retry.delete(sessionID);
    } catch (error) {
      retry.set(sessionID, Date.now() + 60_000);
      throw error;
    }
  };
  const recover = async (sessionID: string, wait: Ticket, proof: Proof) => {
    if (pending.get(sessionID) !== wait || !workers.has(worker)) return;
    const { at, quota, timer, offer } = wait;
    const session = await ctx.session.get({ sessionID });
    const admit = async () => {
      if (!workers.has(worker) || pending.get(sessionID) !== wait) return;
      if (!refilled(proof, wait)) return;
      const open = offer ? unanswered(store, sessionID, offer, quota) : true;
      if (open === undefined) return;
      if (
        !open ||
        !isAstra(session.model) ||
        !isDeepStrictEqual(ticket(session), wait) ||
        !interrupted(store, session, quota, at)
      ) {
        pending.delete(sessionID);
        return;
      }
      await unparks.refilled(session, at, { quota, timer, offer });
      if (pending.get(sessionID) === wait) pending.delete(sessionID);
      return true;
    };
    if (await (offer ? card(offer, admit) : admit())) await finish(sessionID);
  };
  const release = async () => {
    await Promise.all(
      [...retry].map(async ([id, due]) => {
        if (Date.now() < due) return;
        retry.set(id, Infinity);
        await serial(id, () => finish(id)).catch(fail);
      }),
    );
  };
  const check = async () => {
    if (!pending.size) return;
    const proof = await (site.reading ??= refills().finally(() => {
      site.reading = undefined;
    }));
    await Promise.all(
      [...pending].map(async ([id, wait]) => {
        if (refilled(proof, wait)) await serial(id, () => recover(id, wait, proof)).catch(fail);
      }),
    );
  };
  const run = () => Promise.all([release(), check()]);
  const worker = () => void run().catch(fail);
  workers.add(worker);
  const adopt = async () => {
    if (!workers.has(worker)) return;
    if (!site.adopted) {
      const rows = opened(store, (db) => db.query<{ id: string; metadata: string }, []>(outstanding).all());
      for (const { id, metadata } of rows) track(id, JSON.parse(metadata), 0);
      site.adopted = true;
    }
    await run();
  };
  const refresh = () => {
    if ((!pending.size && !retry.size) || site.timer) return;
    site.timer = setTimeout(() => {
      site.timer = undefined;
      workers.values().next().value?.();
    }, 1000);
    site.timer.unref();
  };
  return {
    adopt,
    track,
    refresh,
    close() {
      workers.delete(worker);
      if (workers.size) return;
      clearTimeout(site.timer);
      sites.delete(store);
    },
  };
}
