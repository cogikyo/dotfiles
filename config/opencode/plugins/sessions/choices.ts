import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { Schema } from "effect";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isCollab } from "../collab/rules.ts";
import type { Ref } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { barred, releasing } from "./hold.ts";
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
const selectedAt = Schema.optional(Schema.Finite);
const Global = Schema.Struct({ revision: Schema.String.check(Schema.isUUID(4)), model: Model.Ref, selectedAt });
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Global));
const model = Schema.decodeUnknownSync(Schema.fromJsonString(Model.Ref));
const stamp = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ pick: Schema.optional(Schema.String.check(Schema.isUUID(4))), selectedAt })),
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

export function replace(app: App, ref: Ref) {
  if (!supported(app)) throw new Error("sessions: this host cannot select a model before each reply");
  const choice = Schema.decodeUnknownSync(Global)({
    revision: crypto.randomUUID(),
    model: ref,
    selectedAt: Date.now(),
  });
  write(file, choice);
  return choice;
}

const pin = (generation: string, id: string) => path.join(dir, generation, `${encodeURIComponent(id)}.json`);

export function remember(choice: typeof Global.Type, id: string, ref: Ref) {
  write(pin(choice.revision, id), { ...ref, pick: crypto.randomUUID(), selectedAt: Date.now() });
}

export function revision(choice: typeof Global.Type, id?: string, launched?: number) {
  const local = id ? read(pin(choice.revision, id), stamp) : undefined;
  if (launched !== undefined && Math.max(choice.selectedAt ?? 0, local?.selectedAt ?? 0) > launched) return null;
  return local?.pick ?? choice.revision;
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

export function chosen(choice: typeof Global.Type, id: string) {
  return read(pin(choice.revision, id), model);
}

export async function collab(ctx: Plugin.Context, session: Session) {
  const agent = session.agent ?? (await ctx.agent.list({ location: session.location })).data[0]?.id;
  return isCollab(agent);
}

export function candidate(ctx: Plugin.Context, session: Session) {
  return openRoot(ctx.app, session) && collab(ctx, session);
}

export function managed(ctx: Plugin.Context, session: Session, choice = current(ctx.app)) {
  return !!choice && candidate(ctx, session);
}

const ancestry = `
  WITH RECURSIVE ancestors(id, parent, fork, title) AS (
    SELECT id, parent_id, fork_session_id, title FROM session_v2 WHERE id = ?1
    UNION SELECT s.id, s.parent_id, s.fork_session_id, s.title FROM session_v2 s
      JOIN ancestors a ON s.id IN (a.parent, a.fork)
  ) SELECT title FROM ancestors`;

export function hiddenRoot(store: string, id: string) {
  return opened(store, (db) =>
    db
      .query<{ title: string | null }, [string]>(ancestry)
      .all(id)
      .some(({ title }) => tag(title ?? undefined)?.flags.includes("refusals")),
  );
}

export function openRoot(app: App, session: Pick<Session, "id" | "time" | "title" | "metadata" | "parentID" | "fork">) {
  if (!eligible(session) || session.id.startsWith("ses_aut_") || tag(session.title)?.flags.includes("refusals"))
    return false;
  return !session.fork || !hiddenRoot(located(app.channel), session.id);
}

export function ready(app: App, session: Session) {
  if (session.revert) return false;
  const store = located(app.channel);
  const bar = barred(store, session);
  return !bar || releasing(store, session.id, bar);
}
