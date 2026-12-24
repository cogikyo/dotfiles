import { Plugin } from "@opencode/plugin";
import { mailable } from "../mail/mail.ts";
import {
  add,
  count,
  type Counted,
  groupSize,
  isUsage,
  matches,
  order,
  type Reading,
  reading,
  rows,
  talk,
  trace,
} from "./breakdown.ts";
import { type Counter, counterFor, Uncounted } from "./count.ts";
import { api, type Input, maxRows, type Result } from "./rpc.ts";

function conversation(now: Counted) {
  const turns = [];
  let checkpoint;
  for (const row of talk(now)) {
    if ("name" in row) checkpoint = { name: "Checkpoint", tokens: row.tokens };
    else if (row.user) {
      const at = new Date(row.user.at).toISOString().replace(/\.?0+Z$/u, "Z");
      turns.push({ message_id: row.user.id, at, tokens: row.tokens });
    } else if (checkpoint) checkpoint.tokens += row.tokens;
  }
  const older = Math.max(0, turns.length + (checkpoint ? 1 : 0) - maxRows);
  return {
    rows: [...(checkpoint ? [checkpoint] : []), ...turns.slice(older)],
    folded: older ? { count: older, tokens: add(turns.slice(0, older)) } : undefined,
  };
}

async function root(ctx: Plugin.Context, sessionID: string) {
  const session = await ctx.session.get({ sessionID });
  if (
    session.id !== sessionID ||
    session.location.directory !== ctx.location.directory ||
    !mailable(session) ||
    session.time.archived !== undefined ||
    session.metadata?.closed ||
    session.metadata?.automation ||
    sessionID.startsWith("ses_aut_")
  ) {
    return undefined;
  }
  return session;
}

function reported(found: Reading) {
  const { input: fresh, cache, output, reasoning } = found.usage;
  return {
    message_id: found.id,
    total: found.tokens,
    reported: {
      input: fresh || undefined,
      cache_read: cache.read || undefined,
      cache_write: cache.write || undefined,
      output: output || undefined,
      reasoning: reasoning || undefined,
    },
  };
}

async function details(now: Counted, group: Input["group"], counter: Counter, model: string) {
  if (!group) return {};
  if (group === "conversation") return conversation(now);
  if (!now.prompt[group].length) return { rows: [] };
  const list = await rows(counter, model, now.prompt, group);
  if (list.length > maxRows || list.some(({ name }) => !name || Array.from(name).length > 200 || name.includes("\0")))
    throw new Uncounted("unavailable");
  return {
    rows: list.toSorted((a, b) => b.tokens - a.tokens).map(({ name, tokens, rebuilt }) => ({ name, tokens, rebuilt })),
  };
}

async function split(ctx: Plugin.Context, input: Input, signal: AbortSignal): Promise<Result> {
  const { sessionID, group } = input;
  const session = await root(ctx, sessionID);
  if (!session) return { status: "unavailable" };
  const messages = await ctx.session.context({ sessionID });
  const found = reading(messages, session.revert?.messageID);
  if (!found) return { status: "none" };
  const report = reported(found);
  const counter = counterFor(found.model.providerID, signal);
  if (!counter || !isUsage(input) || !matches(session, found, input) || input.window.model.id !== found.model.id)
    return { status: "reported", ...report };
  const history = trace(messages, found.id);
  if (!history || (!history.turns[0].user && history.opening[0]?.name !== "compaction"))
    return { status: "reported", ...report };
  try {
    signal.throwIfAborted();
    const agents = (await ctx.agent.list()).data;
    const now = await count(counter, { ...input.prompt, session, model: found.model, history, agents });
    const groups = order.flatMap((id) => {
      const figure = groupSize(now, id);
      return figure ? [{ id, ...figure }] : [];
    });
    return { status: "ok", ...report, groups, ...(await details(now, group, counter, found.model.id)) };
  } catch (error) {
    return { status: "failed", ...report, reason: error instanceof Uncounted ? error.reason : "unavailable" };
  }
}

export default Plugin.define({
  id: "context",
  async setup(ctx) {
    await ctx.rpc.register(api, {
      probe: async () => ({}),
      split: (input, { signal }) => split(ctx, input, signal).catch(() => ({ status: "unavailable" as const })),
    });
  },
});
