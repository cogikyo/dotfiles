import type { Plugin } from "@opencode/plugin";
import { Session as Native } from "@opencode/schema/session";
import { Schema } from "effect";
import { stat } from "node:fs/promises";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { keep } from "../openai/preference.ts";
import {
  alike,
  current,
  type Defaults,
  exact,
  included,
  legacy,
  type Local,
  namesAccount,
  open,
  picked,
  resolved,
  same,
  save,
  stored,
  decodeModel,
  saved,
  type Target,
} from "./choices.ts";
import { known, load, loaded, place, stalled } from "./locations.ts";
import { ancestry, conceal, type Link } from "./query.ts";
import { claude } from "./roles.ts";
import { serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
const metadata = Schema.decodeUnknownSync(Schema.fromJsonString(Native.Metadata));

const transitions = `
  SELECT seq, time_created AS at, data -> '$.model' AS model, data -> '$.previous' AS previous,
    NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1 AND type IN ('user', 'shell', 'assistant') AND seq < m.seq) AS opening
  FROM session_message m WHERE session_id = ?1 AND type = 'model-switched' AND seq > ?2 ORDER BY seq`;
type Row = { seq: number; at: number; model: string; previous: string | null; opening: number };

const switched = (ctx: Plugin.Context, id: string, after: number) =>
  opened(located(ctx.app.channel), (db) => db.query<Row, [string, number]>(transitions).all(id, after)).map((row) => ({
    ...row,
    model: decodeModel(row.model),
    previous: row.previous === null ? undefined : decodeModel(row.previous),
  }));
type Transition = ReturnType<typeof switched>[number];

export async function configured(ctx: Plugin.Context, agentID: string | undefined): Promise<Ref | undefined> {
  const agent = agentID ? (await ctx.agent.get({ agentID })).data : (await ctx.agent.list()).data[0];
  if (agent?.model && (agentID || (agent.mode !== "subagent" && !agent.hidden))) return agent.model;
  return (await ctx.model.default()).data ?? undefined;
}

async function created(ctx: Plugin.Context, session: Session, state: Local, first?: Transition) {
  if (state.moving || state.pick || state.follow || session.fork || session.metadata?.origin) return;
  if (state.observed && state.seen < 0) return;
  let model = first ? first.previous : session.model;
  if (state.seen >= 0) {
    if (!first?.opening) return;
    const opening = switched(ctx, session.id, -1)[0];
    if (opening?.seq !== state.seen || !exact(opening.previous, first.model)) return;
    model = opening.previous;
  }
  if (!model) return;
  const here = await destination(ctx, session);
  const shown = await configured(here, session.agent);
  return { model, deliberate: !shown || !alike(model, shown) };
}

async function destination(ctx: Plugin.Context, session: Session) {
  if (place(ctx.location) === place(session.location)) return ctx;
  await load(ctx, session.location);
  const here = loaded(session.location);
  if (!here) throw new Error(`sessions: ${session.location.directory} hasn't loaded`);
  return here;
}

function automatic(state: Local, first?: Transition) {
  const { moving } = state;
  return moving &&
    first &&
    moving.after === state.seen &&
    first.seq > moving.after &&
    exact(first.previous, moving.from) &&
    exact(first.model, moving.to)
    ? first
    : undefined;
}

function accountOnly({ model, previous }: Transition, target: Target) {
  if (!previous || !claude.has(previous.providerID) || !claude.has(model.providerID)) return false;
  if (same(model, previous)) return true;
  return (
    target.source === "default" &&
    namesAccount(target) &&
    same(model, { ...target.model, providerID: model.providerID }) &&
    same(model, { ...previous, providerID: model.providerID })
  );
}

export async function observe(ctx: Plugin.Context, choice: Defaults, session: Session) {
  const state = stored(choice, session.id);
  const since = session.fork ? Math.max(choice.since, session.time.created) : choice.since;
  const unread = switched(ctx, session.id, state.seen);
  const rows = unread.filter(({ at }) => at > since);
  const birth = session.time.created > since && (await created(ctx, session, state, rows[0]));
  const mine = automatic(state, unread[0]);
  let pick = legacy(choice, rows.length ? { ...session, model: rows[0].previous } : session, state);
  const before = resolved(choice, session, { ...state, observed: true, pick });
  const latest = rows.findLast(
    (row) =>
      row !== mine &&
      !accountOnly(row, before) &&
      !(birth && !birth.deliberate && row.opening && same(row.model, birth.model)),
  );
  if (latest) pick = picked(latest.model, latest.at);
  else if (birth && birth.deliberate) pick = picked(birth.model, session.time.created);
  const seen = unread.at(-1)?.seq ?? state.seen;
  const next: Local = { observed: true, seen, pick, follow: pick ? undefined : state.follow };
  const target = resolved(choice, session, next);
  const expired = (pick && target.source === "default") || (next.follow && next.follow.revision !== target.revision);
  if (!state.observed || state.moving || expired || pick !== state.pick || seen !== state.seen) {
    if (latest) keep(ctx.app.channel, session, choice);
    save(choice, session.id, expired ? { seen, observed: true } : next);
  }
  return target;
}

export async function move(ctx: Plugin.Context, choice: Defaults, session: Session, model: Ref) {
  if (exact(session.model, model)) return;
  const sessionID = session.id;
  const state = stored(choice, sessionID);
  const moving = { after: state.seen, from: session.model, to: model };
  save(choice, sessionID, { ...state, moving });
  await ctx.session.switchModel({ sessionID, model });
  await observe(ctx, choice, await ctx.session.get({ sessionID }));
}

export async function assign(ctx: Plugin.Context, sessionID: string, model: Ref) {
  const session = await ctx.session.get({ sessionID });
  const choice = saved();
  const mode = choice === undefined ? "plain" : routing(ctx, session);
  if (mode === "excluded") return;
  if (mode === "plain") return ctx.session.switchModel({ sessionID, model });
  if (!choice) throw new Error("sessions: unreadable model defaults");
  await observe(ctx, choice, session);
  await move(ctx, choice, session, model);
}

export function routing(ctx: Plugin.Context, session: Session) {
  if (!included(ctx.app.channel, session)) return "excluded";
  const here = known(session.location);
  if (session.agent === undefined && !here)
    throw new Error(`sessions: ${session.location.directory} hasn't loaded, so ${session.id}'s agent isn't known`);
  return isCollab(session.agent ?? here?.agent) ? "collab" : "plain";
}

export const managed = (ctx: Plugin.Context, session: Session) => routing(ctx, session) === "collab";

export async function identify(ctx: Plugin.Context, sessionID: string) {
  const session = await ctx.session.get({ sessionID });
  if (!current() || !open(session) || session.agent !== undefined || known(session.location)) return;
  await load(ctx, session.location);
}

type Root = Link & {
  agent: string | null;
  born: number;
  metadata: string | null;
  latest: number | null;
  directory: string;
  workspaceID: string | null;
  archived: number | null;
  model: string | null;
};

const tree = `${ancestry}
  SELECT a.*, s.agent, s.directory, s.workspace_id AS workspaceID, s.time_archived AS archived,
    s.time_created AS born, s.metadata,
    (SELECT seq FROM session_message WHERE session_id = s.id AND type = 'model-switched' ORDER BY seq DESC LIMIT 1) AS latest,
    s.model
  FROM ancestors a JOIN session_v2 s ON a.id = s.id`;

export async function roster(store: string, ids: readonly string[]) {
  const rows = opened(store, (db) => db.query<Root, [string]>(tree).all(JSON.stringify(ids)));
  const hidden = conceal(rows);
  const found = new Map(rows.map((row) => [row.id, row]));
  const live = await Promise.all(
    ids.map(async (id) => {
      const row = found.get(id);
      if (!row || hidden.has(id) || (row.agent !== null && !isCollab(row.agent))) return [];
      const { title, parent, archived, directory } = row;
      const info = row.metadata ? metadata(row.metadata) : undefined;
      if (
        !open({
          id,
          title: title ?? undefined,
          parentID: parent,
          time: { archived: archived ?? undefined },
          metadata: info,
        })
      )
        return [];
      const folder = await stat(directory).catch(() => undefined);
      return folder?.isDirectory()
        ? [
            {
              ...row,
              metadata: info,
              time: { created: row.born },
              model: row.model ? decodeModel(row.model) : undefined,
            },
          ]
        : [];
    }),
  );
  return live.flat();
}

export async function candidates(
  ctx: Plugin.Context,
  store: string,
  ids: readonly string[],
  fail: (error: unknown) => void,
) {
  const rows = await roster(store, ids);
  const unknown = rows.filter((row) => row.agent === null && !known(row) && !stalled(row));
  const places = new Map(unknown.map((row) => [place(row), row]));
  await Promise.all([...places.values()].map((row) => load(ctx, row).catch(fail)));
  const roots = rows.filter((row) => isCollab(row.agent ?? known(row)?.agent));
  const choice = current();
  if (!choice) return [];
  const found = await Promise.all(
    roots.map((row) =>
      serial(row.id, async () => {
        const here = loaded(row) ?? ctx;
        const state = stored(choice, row.id);
        if (!state.moving && (row.latest ?? -1) <= state.seen) {
          if (state.observed || state.pick || (row.born <= choice.since && !legacy(choice, row, state))) return [row];
        }
        const session = await here.session.get({ sessionID: row.id });
        if (!managed(here, session)) return [];
        try {
          await observe(here, choice, session);
        } catch (cause) {
          if (!stalled(row)) throw cause;
          fail(cause);
          return [];
        }
        return [{ ...row, metadata: session.metadata }];
      }),
    ),
  );
  return found.flat();
}
