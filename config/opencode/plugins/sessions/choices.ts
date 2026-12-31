import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import type { Session as Native } from "@opencode/schema/session";
import { DateTime, Schema } from "effect";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { usageProviders } from "../usage/providers.ts";
import { known, load, place, stalled } from "./locations.ts";
import { pool } from "./picks.ts";
import { ancestors, ancestry, conceal, flagged, type Link } from "./query.ts";
import { claude, eligible, provider } from "./roles.ts";
import { tag } from "./tags.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

const Revision = Schema.String.check(Schema.isUUID(4));
const Pick = Schema.Struct({
  revision: Revision,
  model: Model.Ref,
  selectedAt: Schema.Finite,
});
export const OpenAIPin = Schema.Literals(["openai-cogikyo", usageProviders.openaiTrend.id]);
const Default = Schema.Struct({
  ...Pick.fields,
  picks: Schema.optional(Revision),
  openai: Schema.optional(Schema.NullOr(OpenAIPin)),
});
export type Default = typeof Default.Type;
const Local = Schema.Struct({ seen: Schema.Int, pick: Schema.optional(Pick) });
type Local = typeof Local.Encoded;

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Default));
const local = Schema.decodeUnknownSync(Schema.fromJsonString(Local));
const decodeModel = Schema.decodeUnknownSync(Schema.fromJsonString(Model.Ref));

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

const own = (choice: Default, id: string) => file(choice.picks ?? choice.revision, `${encodeURIComponent(id)}.json`);
type Launch = { model: Ref; created: number };

export function explicit(session: Session | Native.Info): Launch | undefined {
  if (session.fork || !session.model || !session.metadata?.origin || session.metadata.pinned !== true) return;
  const at = session.time.created;
  return { model: session.model, created: typeof at === "number" ? at : DateTime.toEpochMillis(at) };
}

function stored(choice: Default, id: string, launch?: Launch): Local {
  const state = read(own(choice, id), local) ?? { seen: -1 };
  if (
    state.pick ||
    !launch ||
    launch.created <= choice.selectedAt ||
    launch.model.providerID !== usageProviders.openai.id ||
    !same(launch.model, choice.model)
  )
    return state;
  const next = { seen: state.seen, pick: picked(launch.model) };
  write(own(choice, id), next);
  return next;
}

export const resolved = (choice: Default, id: string, launch?: Launch) => stored(choice, id, launch).pick ?? choice;

const alike = (a: Ref, b: Ref) => a.id === b.id && provider(a.providerID) === provider(b.providerID);
const same = (a: Ref, b: Ref) => alike(a, b) && (a.variant ?? "default") === (b.variant ?? "default");
export const settled = (model: Ref, target: Ref) =>
  same(model, target) && (target.providerID === pool || model.providerID === target.providerID);
export const namesAccount = ({ model }: Default) => claude.has(model.providerID);

const picked = ({ providerID, id, variant }: Ref) => ({
  revision: crypto.randomUUID(),
  model: { providerID: provider(providerID), id, ...(variant && variant !== "default" ? { variant } : {}) },
  selectedAt: Date.now(),
});

const switches = `
  SELECT seq, time_created AS at, data -> '$.model' AS model, data -> '$.previous' AS previous,
    NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1 AND type IN ('user', 'shell', 'assistant') AND seq < m.seq) AS opening
  FROM session_message m WHERE session_id = ?1 AND type = 'model-switched' AND seq > ?2 ORDER BY seq`;
type Row = { seq: number; at: number; model: string; previous: string | null; opening: number };

const switched = (ctx: Plugin.Context, id: string, after: number) =>
  opened(located(ctx.app.channel), (db) => db.query<Row, [string, number]>(switches).all(id, after)).map((row) => ({
    ...row,
    model: JSON.parse(row.model) as Ref,
    previous: row.previous === null ? undefined : (JSON.parse(row.previous) as Ref),
  }));
type Switch = ReturnType<typeof switched>[number];

export function remember(ctx: Plugin.Context, choice: Default, id: string, model: Ref) {
  const { seen } = stored(choice, id);
  write(own(choice, id), {
    seen: switched(ctx, id, seen).at(-1)?.seq ?? seen,
    pick: picked(model),
  } satisfies typeof Local.Encoded);
}

export const busy = ({ time }: Session) => time.busy !== undefined && time.busy > (time.idle ?? -1);

export async function configured(ctx: Plugin.Context, agentID: string | undefined): Promise<Ref | undefined> {
  const agent = agentID ? (await ctx.agent.get({ agentID })).data : (await ctx.agent.list()).data[0];
  if (agent?.model && (agentID || (agent.mode !== "subagent" && !agent.hidden))) return agent.model;
  return (await ctx.model.default()).data ?? undefined;
}

async function created(ctx: Plugin.Context, choice: Default, session: Session, [first]: readonly Switch[]) {
  const model = first ? first.previous : session.model;
  if (!model || session.fork || session.time.created <= choice.selectedAt) return;
  const { origin, pinned } = session.metadata ?? {};
  if (origin) return pinned === true ? { model, deliberate: true } : undefined;
  const shown = await configured(ctx, session.agent);
  return { model, deliberate: !shown || !alike(model, shown) };
}

export async function observe(ctx: Plugin.Context, choice: Default, session: Session, assigned?: Ref) {
  const { seen, pick } = stored(choice, session.id, explicit(session));
  const since = session.fork ? Math.max(choice.selectedAt, session.time.created) : choice.selectedAt;
  const rows = switched(ctx, session.id, seen).filter(({ at }) => at > since);
  const birth = seen < 0 && !pick ? await created(ctx, choice, session, rows) : undefined;
  const mine = assigned && rows.findLast(({ model }) => same(model, assigned));
  const last = rows.findLast(
    (row) => row !== mine && !(birth && !birth.deliberate && row.opening && same(row.model, birth.model)),
  );
  const target = pick?.model ?? choice.model;
  const fits = (model: Ref) =>
    same(
      !pick && namesAccount(choice) && claude.has(model.providerID)
        ? { ...model, providerID: target.providerID }
        : model,
      target,
    );
  const latest = last?.model ?? (birth?.deliberate ? birth.model : undefined);
  const next = latest && !fits(latest) ? picked(latest) : pick;
  if (next !== pick || rows.some(({ model }) => !fits(model)))
    write(own(choice, session.id), { seen: rows.at(-1)?.seq ?? seen, pick: next } satisfies typeof Local.Encoded);
  return next ?? choice;
}

export async function assign(ctx: Plugin.Context, sessionID: string, model: Ref) {
  const choice = current();
  const session = choice && (await ctx.session.get({ sessionID }));
  if (!session || session.parentID) return ctx.session.switchModel({ sessionID, model });
  await observe(ctx, choice, session);
  await ctx.session.switchModel({ sessionID, model });
  await observe(ctx, choice, session, model);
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
  directory: string;
  workspaceID: string | null;
  archived: number | null;
  closed: string | null;
  created: number;
  explicit: string | null;
};

const tree = `${ancestry}
  SELECT a.*, s.agent, s.directory, s.workspace_id AS workspaceID, s.time_archived AS archived,
    json_type(s.metadata, '$.closed') AS closed, s.time_created AS created,
    CASE WHEN s.fork_session_id IS NULL AND json_type(s.metadata, '$.pinned') = 'true'
      AND json_extract(s.metadata, '$.origin') IS NOT NULL THEN s.model END AS explicit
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
  return rows
    .filter((row) => isCollab(row.agent ?? known(row)?.agent))
    .map(({ id, created: at, explicit: model }) => ({
      id,
      launch: model ? { created: at, model: decodeModel(model) } : undefined,
    }));
}
