import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { Session as Native } from "@opencode/schema/session";
import { DateTime, Schema } from "effect";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { usageProviders } from "../usage/providers.ts";
import { known, load, loaded, place, stalled } from "./locations.ts";
import { opus, pool } from "./picks.ts";
import { ancestors, ancestry, conceal, flagged, type Link } from "./query.ts";
import { claude, eligible, provider, roleOf } from "./roles.ts";
import { tag } from "./tags.ts";
import { serial } from "./writes.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Routing = {
  id: string;
  agent?: string;
  fork?: unknown;
  time: { created: number };
  metadata?: Native.Metadata;
  model?: Ref;
};

const Revision = Schema.String.check(Schema.isUUID(4));
const Selection = Schema.Struct({
  revision: Revision,
  model: Model.Ref,
  selectedAt: Schema.Finite,
});
export const OpenAIPin = Schema.Literals(["openai-cogikyo", usageProviders.openaiTrend.id]);
const Default = Schema.Struct({
  ...Selection.fields,
  picks: Schema.optional(Revision),
  openai: Schema.optional(Schema.NullOr(OpenAIPin)),
});
export type Default = typeof Default.Type;
const Pick = Schema.Struct({
  ...Selection.fields,
  standard: Schema.optional(Schema.Literal(true)),
});
const Local = Schema.Struct({
  seen: Schema.Int,
  pick: Schema.optional(Pick),
  moving: Schema.optional(Schema.Struct({ after: Schema.Int, from: Schema.optional(Model.Ref), to: Model.Ref })),
});
type Local = typeof Local.Encoded;
export const globalWrite = Symbol.for("opencode.sessions.default");

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Default));
const local = Schema.decodeUnknownSync(Schema.fromJsonString(Local));
export const decodeModel = Schema.decodeUnknownSync(Schema.fromJsonString(Model.Ref));
const metadata = Schema.decodeUnknownSync(Schema.fromJsonString(Native.Metadata));

const file = (...names: string[]) =>
  path.join(
    process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
    "opencode",
    "reply-defaults",
    ...names,
  );

function read<T>(name: string, parse: (text: string) => T) {
  try {
    return parse(readFileSync(name, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

function write(name: string, data: unknown) {
  mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  const temp = `${name}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  renameSync(temp, name);
}

export const storage = { file, read, write };

export function saved() {
  try {
    return read(file("global.json"), decode);
  } catch {
    return null;
  }
}

export const current = () => saved() ?? undefined;

export function replace(before: Default | undefined, model: Ref, revision: string, pin?: typeof OpenAIPin.Type) {
  const keep =
    before &&
    model.providerID === usageProviders.openai.id &&
    same(model, before.model) &&
    pin !== (before.openai ?? undefined);
  const next = Schema.decodeUnknownSync(Default)({
    revision,
    model,
    selectedAt: keep ? before.selectedAt : Date.now(),
    picks: keep ? (before.picks ?? before.revision) : undefined,
    openai: pin ?? (before?.openai !== undefined ? null : undefined),
  });
  write(file("global.json"), next);
  const choice = current();
  if (choice?.revision !== revision) throw new Error("sessions: the saved default did not read back");
  return choice;
}

export const folder = (choice: Default) => choice.picks ?? choice.revision;
const own = (choice: Default, id: string) => file(folder(choice), `${encodeURIComponent(id)}.json`);

type Launch = { model: Ref; created: number };

export function explicit(session: Session | Native.Info): Launch | undefined {
  if (session.fork || !session.model || !session.metadata?.origin || session.metadata.pinned !== true) return;
  const at = session.time.created;
  return { model: session.model, created: typeof at === "number" ? at : DateTime.toEpochMillis(at) };
}

const stored = (choice: Default, id: string): Local => read(own(choice, id), local) ?? { seen: -1 };

export function resolved(choice: Default, id: string, launch?: Launch) {
  const state = stored(choice, id);
  return state.pick ?? (launch && launch.created > choice.selectedAt ? picked(launch.model) : choice);
}

const alike = (a: Ref, b: Ref) => a.id === b.id && provider(a.providerID) === provider(b.providerID);
const same = (a: Ref, b: Ref) => alike(a, b) && (a.variant ?? "default") === (b.variant ?? "default");
export const settled = (model: Ref, target: Ref) =>
  same(model, target) && (target.providerID === pool || model.providerID === target.providerID);
export const namesAccount = ({ model }: Default) => claude.has(model.providerID);

const picked = ({ providerID, id, variant }: Ref, selectedAt = Date.now()): typeof Pick.Encoded => ({
  revision: crypto.randomUUID(),
  model: { providerID: provider(providerID), id, ...(variant && variant !== "default" ? { variant } : {}) },
  selectedAt,
});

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

export function remember(choice: Default, id: string, model: Ref) {
  const { seen } = stored(choice, id);
  write(own(choice, id), { seen, pick: picked(model) });
}

export const busy = ({ time }: Session) => time.busy !== undefined && time.busy > (time.idle ?? -1);

export async function configured(ctx: Plugin.Context, agentID: string | undefined): Promise<Ref | undefined> {
  const agent = agentID ? (await ctx.agent.get({ agentID })).data : (await ctx.agent.list()).data[0];
  if (agent?.model && (agentID || (agent.mode !== "subagent" && !agent.hidden))) return agent.model;
  return (await ctx.model.default()).data ?? undefined;
}

async function created(
  ctx: Plugin.Context,
  choice: Default,
  session: Routing,
  state: Local,
  [first]: readonly Transition[],
  home = configured,
) {
  const { pick, seen } = state;
  if (state.moving || pick || session.fork || session.time.created <= choice.selectedAt) return;
  let model = first ? first.previous : session.model;
  if (seen >= 0) {
    if (!first?.opening || session.metadata?.origin) return;
    const opening = switched(ctx, session.id, -1)[0];
    if (opening?.seq !== seen || !exact(opening.previous, first.model)) return;
    model = opening.previous;
  }
  if (!model) return;
  const { origin, pinned } = session.metadata ?? {};
  if (origin) return pinned === true ? { model, deliberate: true, pinned: true } : undefined;
  const shown = await home(ctx, session.agent);
  return { model, deliberate: !shown || !alike(model, shown) };
}

function initial(choice: Default, session: Routing, pick: Local["pick"]): Local["pick"] {
  if (pick && !pick.standard) return pick;
  const fresh = !session.fork && session.time.created > choice.selectedAt;
  const { origin, prefer, pmSince } = session.metadata ?? {};
  const standard =
    roleOf(session) === "coordinator" && typeof pmSince === "number" && pmSince > choice.selectedAt
      ? { providerID: pool, id: opus.modelID, variant: opus.variant }
      : fresh && origin && typeof prefer === "string"
        ? Model.Ref.parse(prefer)
        : undefined;
  if (!standard) return;
  return pick && same(pick.model, standard) ? pick : { ...picked(standard, 0), standard: true };
}

const exact = (a?: Ref, b?: Ref) => (a && b ? a.providerID === b.providerID && same(a, b) : a === b);

export async function observe(ctx: Plugin.Context, choice: Default, session: Session) {
  const state = stored(choice, session.id);
  const since = session.fork ? Math.max(choice.selectedAt, session.time.created) : choice.selectedAt;
  const unread = switched(ctx, session.id, state.seen);
  const rows = unread.filter(({ at }) => at > since);
  const birth = await created(ctx, choice, session, state, rows);
  const { moving } = state;
  const mine = moving && rows.find((row) => exact(row.model, moving.to));
  const latest = rows.findLast(
    (row) => row !== mine && !(birth && !birth.deliberate && row.opening && same(row.model, birth.model)),
  );
  let pick = state.pick;
  if (latest) {
    const { model } = latest;
    const target = pick?.model ?? choice.model;
    const account = !pick && namesAccount(choice) && claude.has(model.providerID);
    if (pick?.standard || !same(account ? { ...model, providerID: target.providerID } : model, target))
      pick = picked(model);
  } else if (birth?.deliberate) {
    pick = picked(birth.model);
    if (birth.pinned) pick = { ...pick, model: birth.model };
  }
  pick = initial(choice, session, pick);
  const seen = unread.at(-1)?.seq ?? state.seen;
  if ((moving || pick !== state.pick || seen !== state.seen) && current()?.revision === choice.revision)
    write(own(choice, session.id), { seen, pick });
  return pick ?? choice;
}

export async function move(ctx: Plugin.Context, choice: Default, session: Session, model: Ref) {
  if (exact(session.model, model)) return;
  const sessionID = session.id;
  const state = stored(choice, sessionID);
  const moving = { after: state.seen, from: session.model, to: model };
  write(own(choice, sessionID), { ...state, moving });
  await ctx.session.switchModel({ sessionID, model });
  await observe(ctx, choice, await ctx.session.get({ sessionID }));
}

export async function assign(ctx: Plugin.Context, sessionID: string, model: Ref) {
  return serial(globalWrite, async () => {
    const choice = current();
    const session = choice && (await ctx.session.get({ sessionID }));
    if (!session || session.parentID) return ctx.session.switchModel({ sessionID, model });
    await observe(ctx, choice, session);
    await move(ctx, choice, session, model);
  });
}

export function included(channel: string, session: Parameters<typeof eligible>[0] & { fork?: unknown }) {
  return open(session) && !(session.fork && hiddenRoot(located(channel), session.id));
}

export function managed(ctx: Plugin.Context, session: Session) {
  if (!current() || !included(ctx.app.channel, session)) return false;
  const here = known(session.location);
  if (session.agent === undefined && !here)
    throw new Error(`sessions: ${session.location.directory} hasn't loaded, so ${session.id}'s agent isn't known`);
  return isCollab(session.agent ?? here?.agent);
}

export async function followsPin(ctx: Plugin.Context, sessionID: string) {
  const choice = current();
  if (!choice || !namesAccount(choice)) return false;
  return managed(ctx, await ctx.session.get({ sessionID })) && resolved(choice, sessionID) === choice;
}

export async function identify(ctx: Plugin.Context, sessionID: string) {
  const session = await ctx.session.get({ sessionID });
  if (!current() || !open(session) || session.agent !== undefined || known(session.location)) return;
  await load(ctx, session.location);
}

export function hiddenRoot(store: string, id: string) {
  return opened(store, (db) => ancestors(db, [id]).some(flagged));
}

const open = (session: Parameters<typeof eligible>[0]) =>
  eligible(session) && !session.id.startsWith("ses_aut_") && !tag(session.title)?.flags.includes("refusals");

type Root = Link & {
  agent: string | null;
  born: number;
  metadata: string | null;
  latest: number | null;
  directory: string;
  workspaceID: string | null;
  archived: number | null;
  closed: string | null;
  model: string | null;
};

const tree = `${ancestry}
  SELECT a.*, s.agent, s.directory, s.workspace_id AS workspaceID, s.time_archived AS archived,
    s.time_created AS born, s.metadata,
    (SELECT seq FROM session_message WHERE session_id = s.id AND type = 'model-switched' ORDER BY seq DESC LIMIT 1) AS latest,
    json_type(s.metadata, '$.closed') AS closed, s.model
  FROM ancestors a JOIN session_v2 s ON a.id = s.id`;

export async function roster(store: string, ids: readonly string[]) {
  const rows = opened(store, (db) => db.query<Root, [string]>(tree).all(JSON.stringify(ids)));
  const hidden = conceal(rows);
  const found = new Map(rows.map((row) => [row.id, row]));
  const live = await Promise.all(
    ids.map(async (id) => {
      const row = found.get(id);
      if (!row || hidden.has(id) || (row.agent !== null && !isCollab(row.agent))) return [];
      const { title, parent, archived, closed, directory } = row;
      if (
        !open({
          id,
          title: title ?? undefined,
          parentID: parent,
          time: { archived: archived ?? undefined },
          metadata: { closed: closed ?? undefined },
        })
      )
        return [];
      const info = await stat(directory).catch(() => undefined);
      return info?.isDirectory() ? [row] : [];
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
  if (!choice) return roots;
  const homes = new Map<string, ReturnType<typeof configured>>();
  const home: typeof configured = (here, agent) =>
    homes.getOrInsertComputed(JSON.stringify([place(here.location), agent]), () => configured(here, agent));
  await Promise.all(
    roots.map((row) =>
      serial(row.id, async () => {
        const here = loaded(row) ?? ctx;
        const state = stored(choice, row.id);
        if (!state.moving && (row.latest ?? -1) <= state.seen) {
          const view = {
            id: row.id,
            time: { created: row.born },
            agent: row.agent ?? undefined,
            fork: row.fork,
            metadata: row.metadata ? metadata(row.metadata) : undefined,
            model: row.model ? decodeModel(row.model) : undefined,
          };
          if (
            !(await created(here, choice, view, state, [], home))?.deliberate &&
            initial(choice, view, state.pick) === state.pick
          )
            return;
        }
        const session = await here.session.get({ sessionID: row.id });
        if (managed(here, session)) await observe(here, choice, session);
      }),
    ),
  );
  return roots;
}
