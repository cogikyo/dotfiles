import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { Schema } from "effect";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { barred, releasing } from "./hold.ts";
import { conceal, type Link } from "./query.ts";
import { eligible } from "./roles.ts";
import { tag } from "./tags.ts";

type App = Pick<Plugin.Context["app"], "version" | "channel">;
type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

const dir = path.join(
  process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
  "opencode",
  "reply-defaults",
);
const file = path.join(dir, "global.json");
const Global = Schema.Struct({
  revision: Schema.String.check(Schema.isUUID(4)),
  model: Model.Ref,
  selectedAt: Schema.optional(Schema.Finite),
});
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Global));
const local = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ...Model.Ref.fields,
      pick: Schema.optional(Global.fields.revision),
      selectedAt: Global.fields.selectedAt,
    }),
  ),
);

export const supported = (app: Pick<App, "version">) => app.version === "2.6.6-turn-selection.bb455f039.r7";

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

export function current(app: App) {
  if (supported(app)) return read(file, decode);
}

export function follow(changed: () => void) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const watcher = watch(dir, { recursive: true }, (_, name) => {
    if (name && !name.endsWith(".tmp")) changed();
  });
  watcher.unref();
  return watcher;
}

export function replace(app: App, ref: Ref, generation: string = crypto.randomUUID()) {
  if (!supported(app)) throw new Error("sessions: this host cannot select a model before each reply");
  const choice = Schema.decodeUnknownSync(Global)({ revision: generation, model: ref, selectedAt: Date.now() });
  write(file, choice);
  return choice;
}

const pin = (generation: string, id: string) => path.join(dir, generation, `${encodeURIComponent(id)}.json`);

export function remember(choice: typeof Global.Type, id: string, ref: Ref) {
  write(pin(choice.revision, id), { ...ref, pick: crypto.randomUUID(), selectedAt: Date.now() });
}

export function resolved(choice: typeof Global.Type, id?: string) {
  const saved = id ? read(pin(choice.revision, id), local) : undefined;
  if (!saved) return { ...choice, pinned: false };
  const { pick, selectedAt, ...model } = saved;
  return {
    model,
    revision: pick ?? choice.revision,
    selectedAt: Math.max(choice.selectedAt ?? 0, selectedAt ?? 0),
    pinned: true,
  };
}

export function revision(choice: typeof Global.Type, id?: string, launched?: number) {
  const next = resolved(choice, id);
  return launched !== undefined && (next.selectedAt ?? 0) > launched ? null : next.revision;
}

export function explicit(app: App, choice: typeof Global.Type, session: Session, ref: Ref) {
  if (session.agent && !isCollab(session.agent)) return false;
  if (!openRoot(app, session)) return false;
  remember(choice, session.id, ref);
  return true;
}

export function draft(app: App, choice: typeof Global.Type, id: string, ref?: Ref) {
  const name = pin(choice.revision, id);
  if (!ref && !existsSync(name)) return;
  if (opened(located(app.channel), (db) => db.query("SELECT 1 FROM session_v2 WHERE id = ?1").get(id))) return;
  if (ref) remember(choice, id, ref);
  else unlinkSync(name);
}

async function defaultCollab(ctx: Plugin.Context, location: { directory: string; workspaceID?: string }) {
  const signal = AbortSignal.timeout(2500);
  const first = async () => (await ctx.agent.list({ location }, { signal })).data[0]?.id;
  const agent = await first();
  if (agent !== undefined) return isCollab(agent);
  for await (const event of ctx.event.subscribe({ types: ["agent.updated"], signal })) {
    if (event.location?.directory === location.directory && event.location.workspaceID === location.workspaceID) break;
  }
  const loaded = await first();
  if (loaded === undefined) throw new Error("sessions: the location's default agent is unavailable");
  return isCollab(loaded);
}

export function candidate(ctx: Plugin.Context, session: Session) {
  if (!openRoot(ctx.app, session)) return false;
  return session.agent === undefined ? defaultCollab(ctx, session.location) : isCollab(session.agent);
}

export function managed(ctx: Plugin.Context, session: Session, choice = current(ctx.app)) {
  return !!choice && candidate(ctx, session);
}

const ancestry = `
  WITH RECURSIVE ancestors(id, parent, fork, title) AS (
    SELECT id, parent_id, fork_session_id, title FROM session_v2 WHERE id IN (SELECT value FROM json_each(?1))
    UNION SELECT s.id, s.parent_id, s.fork_session_id, s.title FROM session_v2 s
      JOIN ancestors a ON s.id IN (a.parent, a.fork)
  )`;

export function hiddenRoot(store: string, id: string) {
  return opened(store, (db) =>
    db
      .query<{ title: string | null }, [string]>(`${ancestry} SELECT title FROM ancestors`)
      .all(JSON.stringify([id]))
      .some(({ title }) => tag(title ?? undefined)?.flags.includes("refusals")),
  );
}

const open = (session: Parameters<typeof eligible>[0]) =>
  eligible(session) && !session.id.startsWith("ses_aut_") && !tag(session.title)?.flags.includes("refusals");

export function openRoot(app: App, session: Pick<Session, "id" | "time" | "title" | "metadata" | "parentID" | "fork">) {
  return open(session) && (!session.fork || !hiddenRoot(located(app.channel), session.id));
}

type Root = Link & {
  agent: string | null;
  directory: string;
  workspaceID: string | null;
  archived: number | null;
  closed: string | null;
};

const roster = `${ancestry}
  SELECT a.*, s.agent, s.directory, s.workspace_id AS workspaceID, s.time_archived AS archived,
    json_type(s.metadata, '$.closed') AS closed
  FROM ancestors a JOIN session_v2 s ON a.id = s.id`;

export async function candidates(ctx: Plugin.Context, store: string, roots: readonly string[]) {
  const rows = opened(store, (db) => db.query<Root, [string]>(roster).all(JSON.stringify(roots)));
  const hidden = conceal(rows);
  const requested = new Set(roots);
  const defaults = new Map<string, Promise<boolean>>();
  const matches = await Promise.all(
    rows.map(async (row) => {
      const { id, title, parent, archived, closed, agent, directory, workspaceID } = row;
      if (!requested.has(id) || hidden.has(id)) return;
      if (
        !open({
          id,
          title: title ?? undefined,
          parentID: parent,
          time: { archived: archived ?? undefined },
          metadata: { closed: closed ?? undefined },
        })
      )
        return;
      const info = await stat(directory).catch(() => undefined);
      if (!info?.isDirectory()) return;
      if (agent !== null) return isCollab(agent) ? id : undefined;
      const location = { directory, workspaceID: workspaceID ?? undefined };
      const key = JSON.stringify(location);
      const selected = defaults.get(key) ?? defaultCollab(ctx, location).catch(() => false);
      defaults.set(key, selected);
      return (await selected) ? id : undefined;
    }),
  );
  return matches.filter((id) => id !== undefined);
}

export function ready(app: App, session: Session) {
  if (session.revert) return false;
  const store = located(app.channel);
  const bar = barred(store, session);
  return !bar || releasing(store, session.id, bar);
}
