import type { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { RootID } from "../focus/rpc.ts";
import { opened } from "../mail/store.ts";
import { retag, tag } from "./tags.ts";

const line = (limit: number) =>
  Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(limit), Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u));
const finding = { issue: line(120), evidence: line(240) };
const Fix = Schema.Struct({ root: RootID, ...finding, at: Schema.Finite, clearSeq: Schema.optionalKey(Schema.Int) });
const history = Schema.is(Schema.Array(Fix));

export const Resolve = Schema.Struct({ sessionID: RootID, ...finding, remaining: Schema.Boolean });
export const Resolution = Schema.Struct({ sessionID: RootID, recorded: Schema.Boolean, remaining: Schema.Boolean });

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

async function visible(ctx: Plugin.Context, sessionID: string): Promise<Session> {
  const session = await ctx.session.get({ sessionID });
  if (tag(session.title)?.flags.includes("refusals"))
    throw new Error("session_resolve: caller or target is hidden by the refusals flag");
  const parent = session.parentID ?? session.fork?.sessionID;
  if (parent) await visible(ctx, parent);
  return session;
}

async function target(ctx: Plugin.Context, sessionID: string) {
  const session = await visible(ctx, sessionID);
  if (session.parentID) throw new Error("session_resolve: target must be a top-level session");
  const current = tag(session.title);
  if (!current?.state || !session.title) throw new Error("session_resolve: target needs a closing state");
  const { busy, idle } = session.time;
  if (busy !== undefined && (idle === undefined || busy > idle)) throw new Error("session_resolve: target is busy");
  const { issueResolutions = [], ...metadata } = session.metadata ?? {};
  const fixes: unknown = issueResolutions;
  if (!history(fixes)) throw new Error("session_resolve: invalid resolution history");
  return { busy, title: session.title, current, metadata, fixes };
}

const sequence = (store: string, sessionID: string) =>
  opened(store, (db) => {
    const query = db.query<{ seq: number }, [string]>("SELECT seq FROM event_sequence WHERE aggregate_id = ?");
    return query.get(sessionID)?.seq ?? -1;
  });

function pending(last: typeof Fix.Type | undefined, input: typeof Resolve.Type, seq: number | undefined) {
  return (
    seq !== undefined &&
    last?.clearSeq === seq &&
    last.root === input.sessionID &&
    last.issue === input.issue &&
    last.evidence === input.evidence
  );
}

export async function resolve(ctx: Plugin.Context, store: string, caller: string, input: typeof Resolve.Type) {
  const { sessionID, issue, evidence, remaining } = input;
  if (sessionID === caller) throw new Error("session_resolve: target must be a different session");
  if ((await visible(ctx, caller)).parentID)
    throw new Error("session_resolve: only top-level sessions can resolve issues");
  const seq = remaining ? undefined : sequence(store, sessionID);
  const { busy, title, current, metadata, fixes } = await target(ctx, sessionID);
  const flagged = current.flags.includes("issues");
  const prior = fixes.some((fix) => fix.root === sessionID && fix.issue.toLowerCase() === issue.toLowerCase());
  if (prior && (!flagged || !pending(fixes.at(-1), input, seq)))
    return { sessionID, recorded: false, remaining: flagged };
  if (!flagged) throw new Error("session_resolve: target needs ISSUES");

  const issueResolutions = [...fixes];
  if (!prior) {
    issueResolutions.push({
      root: sessionID,
      issue,
      evidence,
      at: Date.now(),
      ...(seq === undefined ? {} : { clearSeq: seq + 1 }),
    });
    await ctx.session.update({ sessionID, metadata: { ...metadata, issueResolutions } });
  }
  if (!remaining) {
    const latest = await target(ctx, sessionID);
    if (
      latest.title !== title ||
      latest.busy !== busy ||
      !isDeepStrictEqual(latest.fixes, issueResolutions) ||
      !pending(latest.fixes.at(-1), input, sequence(store, sessionID))
    )
      throw new Error("session_resolve: recorded the fix but the session changed; recheck ISSUES");
    const next = retag(title, { state: current.state, flags: current.flags.filter((flag) => flag !== "issues") });
    await ctx.session.update({ sessionID, title: next });
  }
  return { sessionID, recorded: !prior, remaining };
}
