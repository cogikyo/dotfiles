import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { readTail, type Entry } from "../compact/history.ts";
import { notes } from "../compact/live.ts";
import { open as outstanding } from "../mail/mail.ts";
import { ledger, opened, place } from "../mail/store.ts";
import type { Row } from "../question/rpc.ts";
import { obstacle, type proposals } from "./ask.ts";
import { picker } from "./decision.ts";
import { opener } from "./handoff.ts";
import { frozen, halts } from "./hold.ts";
import { inventory } from "./inventory.ts";
import type { Park } from "./park.ts";
import { active, eligible, leads, maintainer, stayOpen } from "./roles.ts";
import type { api, Request, Routed } from "./rpc.ts";
import { stamp, terms, type Terms } from "./terms.ts";
import { draft } from "./wake.ts";
import { admit, serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Context = RpcCallContext<(typeof api)["methods"]["park"]>;
type Refusal = { refuse: "stale" | "child_session" | "refusals"; why: string };
type Plan =
  | { route: "queued"; questions?: Pick<Row, "id" | "state" | "reopened">[] }
  | { route: "parked" | "proposed"; park: Park & Pick<Terms, "wake"> };

const budget = 20_000;
const skew = 5 * 60_000;
const clipped = 16_000;
const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const missing = Schema.is(
  Schema.Struct({ _tag: Schema.Literals(["Session.NotFoundError", "SessionNotFoundError"]) }),
);
const main = { route: "queued" } as const;
const hold =
  "\nPark only, with `resume: false`. Leave open cards open and dismissed cards closed. Do not answer, hide or re-ask them. This grants no approval. Do not resume work.";

const newer = `
  SELECT 1 FROM session_message WHERE session_id = ?1 AND type IN ('user', 'synthetic') AND time_created > ?2
  UNION ALL
  SELECT 1 FROM session_inbox WHERE session_id = ?1 AND time_created > ?2
  LIMIT 1`;

const sent = `
  SELECT 1 FROM session_message WHERE session_id = ?1 AND id = ?2
  UNION ALL
  SELECT 1 FROM session_inbox WHERE session_id = ?1 AND id = ?2
  LIMIT 1`;

const lanes = `
  SELECT 1 FROM session_v2 WHERE parent_id = ?1
    AND json_type(metadata, '$.lane') = 'text' AND json_type(metadata, '$.closed') IS NULL
  LIMIT 1`;

export function identity({ sessionID, kind, detail, note, at }: Request) {
  const hash = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([sessionID, kind, detail ?? null, note ?? null, at]))
    .digest();
  const time = ((BigInt(at) * 0x1000n + 1n) & 0xffffffffffffn).toString(16).padStart(12, "0");
  return `msg_${time}${Array.from(hash.subarray(0, 14), (byte) => chars[byte % 62]).join("")}`;
}

function moved(ctx: Plugin.Context, store: string, session: Session) {
  const where = place(session.id, store);
  return (
    session.location.directory !== ctx.location.directory ||
    where?.directory !== ctx.location.directory ||
    where.workspaceID !== (ctx.location.workspaceID ?? null)
  );
}

function stale(ctx: Plugin.Context, store: string, session: Session, at: number) {
  if (
    !eligible(session) ||
    session.id.startsWith("ses_aut_") ||
    session.metadata?.automation ||
    session.revert ||
    session.metadata?.park !== undefined
  )
    return "is closed, parked or changing";
  if (moved(ctx, store, session)) return "moved to another location";
  if (at > Date.now() + skew) return "has a request time in the future";
  if (opened(store, (db) => db.query(newer).get(session.id, at))) return "has newer input";
  if (session.metadata?.parkAsk !== undefined) return "has a pending Park review";
}

function owes(store: string, session: Session) {
  const { parkReturn, lapsed } = session.metadata ?? {};
  if (parkReturn !== undefined || lapsed !== undefined || maintainer(active(session))) return true;
  if (opened(store, (db) => db.query(lanes).get(session.id))) return true;
  if ([...inventory(store).roots.values()].some(({ on }) => on === session.id)) return true;
  return outstanding(ledger(session.id, store)).length > 0;
}

function reply(entries: readonly Entry[], at: number) {
  const index = entries.findLastIndex(({ kind }) => kind === "assistant");
  const last = entries[index];
  if (last?.kind !== "assistant" || last.finish !== "stop") return;
  if (!last.parts.some((part) => part.type === "text" && part.text.trim())) return;
  const after = entries.slice(index + 1);
  const ended = (entry: Entry) => entry.kind === "idle" && entry.outcome === "succeeded" && entry.at < at;
  if (after.length && after.every(ended)) return last;
}

export async function carry(store: string, session: Session, at: number) {
  const { busy = 0, idle = 0 } = session.time;
  if (session.outcome !== "succeeded" || Math.max(busy, idle) >= at) return;
  const last = reply(readTail(session.id, store), at);
  if (!last) return;
  const standing = await notes(session.id);
  if (standing.state === "unreadable") return;
  const written = standing.state === "written";
  if (written && /^## Regroup\b/mu.test(standing.text)) return;
  const step = `Review the ${stamp(last.at)} reply${written ? ", standing notes" : ""} and later input before any work.`;
  if (!written || standing.text.length <= clipped) return step;
  return `${step} The checkpoint clips the standing notes, so consider a regroup.`;
}

async function assess(ctx: Plugin.Context, store: string, session: Session, input: Request): Promise<Refusal | Plan> {
  if (session.parentID) return { refuse: "child_session", why: "is a child session; only roots park" };
  if (inventory(store).hidden.has(session.id))
    return { refuse: "refusals", why: "is hidden from agents by the refusals flag" };
  if (leads(session)) return { refuse: "stale", why: `is an Owner or PM. ${stayOpen}` };
  const issue = stale(ctx, store, session, input.at);
  if (issue) return { refuse: "stale", why: issue };
  const { blocker, flow, questions } = await obstacle(ctx, store, session);
  if (blocker === "closed" || blocker === "decision" || blocker === "hold")
    return { refuse: "stale", why: "has an open decision or hold that a prompt would cancel or supersede" };
  if (questions)
    return { route: "queued", questions: questions.map(({ id, state, reopened }) => ({ id, state, reopened })) };
  const found = terms(input.kind, input.detail, input.at);
  if (!found || blocker || flow || owes(store, session)) return main;
  const next = await carry(store, session, input.at);
  if (!next) return main;
  const { wake, why } = found;
  const park = { ...draft({ why, next, note: input.note, wake, resume: false }), wake, at: Date.now(), by: session.id };
  return { route: found.exact ? "parked" : "proposed", park };
}

const snapshot = ({ title, metadata, time, outcome, revert, location }: Session) => ({
  title,
  metadata,
  time: [time.busy, time.idle, time.archived],
  outcome,
  revert,
  location,
});

const outcome = (verdict: Refusal | Plan) => {
  if ("refuse" in verdict || verdict.route === "queued") return verdict;
  const { at, ...park } = verdict.park;
  return { route: verdict.route, park };
};

export function requests(ctx: Plugin.Context, store: string, asks: ReturnType<typeof proposals>) {
  const load = (sessionID: string) =>
    ctx.session.get({ sessionID }).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });

  return (input: Request, context: Context) => {
    const open = opener(ctx.location);
    const deadline = Date.now() + budget;
    const { sessionID } = input;
    const id = identity(input);
    const refuse = (type: Refusal["refuse"], why: string) =>
      context.error(type, `sessions: ${sessionID} ${why}`, { sessionID });
    const due = () => {
      if (Date.now() > deadline || context.signal.aborted)
        throw new Error("sessions: park request ran out of time before any change");
    };
    const assessed = async () => {
      due();
      const session = await load(sessionID);
      return session && { session, verdict: await assess(ctx, store, session, input) };
    };
    return serial(sessionID, async () => {
      if (opened(store, (db) => db.query(sent).get(sessionID, id))) return refuse("stale", "already has this request");
      const first = await assessed();
      if (!first) return refuse("stale", "no longer exists");
      if ("refuse" in first.verdict) return refuse(first.verdict.refuse, first.verdict.why);
      const second = await assessed();
      if (
        !second ||
        !isDeepStrictEqual(snapshot(first.session), snapshot(second.session)) ||
        !isDeepStrictEqual(outcome(first.verdict), outcome(second.verdict))
      )
        return refuse("stale", "changed while the request was checked");
      const { session, verdict } = second;
      if ("refuse" in verdict) return refuse(verdict.refuse, verdict.why);
      due();
      if (opened(store, (db) => db.query(newer).get(sessionID, input.at))) return refuse("stale", "has newer input");
      if (verdict.route !== "queued") {
        if (verdict.route === "parked") await asks.direct(session, verdict.park);
        else await asks.offer(session, verdict.park, open, true);
        return { route: verdict.route } satisfies Routed;
      }
      if (opened(store, (db) => halts(db, session))) return refuse("stale", "is stopped");
      const cards = verdict.questions?.map((card) => card.id);
      const held = cards !== undefined || frozen(store, session);
      const choice = JSON.stringify({ kind: input.kind, detail: input.detail, note: input.note });
      const text = picker + choice + (held ? hold : "");
      const metadata = { parkMenu: true, ...(held && { parkResume: false }), ...(cards && { parkQuestions: cards }) };
      await admit(id, () => ctx.session.prompt({ sessionID, id, text, delivery: "queue", metadata }));
      return { route: "queued", messageID: id } satisfies Routed;
    });
  };
}
