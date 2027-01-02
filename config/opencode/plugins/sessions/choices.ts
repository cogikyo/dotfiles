import { Model } from "@opencode/schema/model";
import { Schema } from "effect";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Ref } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { usageProviders } from "../usage/providers.ts";
import { opus, pool } from "./picks.ts";
import { ancestors, flagged } from "./query.ts";
import { claude, Effective, effective, eligible, provider, recover } from "./roles.ts";
import { tag } from "./tags.ts";

const Revision = Schema.String.check(Schema.isUUID(4));
const Selection = Schema.Struct({
  revision: Revision,
  model: Model.Ref,
  selectedAt: Schema.Finite,
});
export const OpenAIPin = Schema.Literals(["openai-cogikyo", usageProviders.openaiTrend.id]);
const Entry = Schema.Struct({
  ...Selection.fields,
  openai: Schema.optional(OpenAIPin),
});
const Defaults = Schema.Struct({
  revision: Revision,
  picks: Revision,
  since: Schema.Finite,
  seed: Schema.optional(Revision),
  previous: Schema.optional(Schema.Union([Revision, Schema.Literal("")])),
  retired: Schema.optional(Schema.Literal(true)),
  roles: Schema.Record(Effective, Entry),
});
export type Defaults = typeof Defaults.Encoded;
const Original = Schema.Struct({
  ...Selection.fields,
  picks: Schema.optional(Revision),
  openai: Schema.optional(Schema.NullOr(OpenAIPin)),
});
const Binding = Schema.Struct({ role: Effective, base: Revision });
const Pick = Schema.Struct({
  ...Selection.fields,
  standard: Schema.optional(Schema.Literal(true)),
  temporary: Schema.optional(Binding),
});
const Local = Schema.Struct({
  seen: Schema.Int,
  observed: Schema.optional(Schema.Literal(true)),
  pick: Schema.optional(Pick),
  follow: Schema.optional(
    Schema.Struct({ ...Binding.fields, revision: Revision, previous: Revision, selectedAt: Schema.Finite }),
  ),
  moving: Schema.optional(Schema.Struct({ after: Schema.Int, from: Schema.optional(Model.Ref), to: Model.Ref })),
});
export type Local = typeof Local.Encoded;
export type Target = typeof Entry.Encoded & { source: "pin" | "temporary" | "default"; role: Effective };
export type Routing = Pick<Parameters<typeof recover>[0], "id" | "metadata" | "parentID"> & {
  fork?: unknown;
  model?: Ref;
  time?: { created?: number };
};

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Union([Defaults, Original])), {
  onExcessProperty: "error",
});
const decodeLocal = Schema.decodeUnknownSync(Schema.fromJsonString(Local));
export const decodeModel = Schema.decodeUnknownSync(Schema.fromJsonString(Model.Ref));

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

export function saved(): Defaults | undefined | null {
  try {
    const old = read(file("global.json"), decode);
    if (!old || "roles" in old) return old;
    const { revision, picks, openai, model, selectedAt } = old;
    const entry = { revision, model, selectedAt, openai: openai ?? undefined };
    return {
      revision,
      picks: picks ?? revision,
      since: selectedAt,
      seed: revision,
      retired: openai !== undefined ? true : undefined,
      roles: { owner: entry, coordinator: entry, maintainer: entry, contributor: entry },
    };
  } catch {
    return null;
  }
}

export const current = () => saved() ?? undefined;

export function replace(
  before: Defaults | undefined,
  model: Ref,
  revision: string,
  pin?: typeof OpenAIPin.Type,
  roles: readonly Effective[] = Effective.literals,
) {
  const selectedAt = Date.now();
  const entries = { ...before?.roles };
  for (const role of roles) entries[role] = { model, revision, selectedAt, openai: pin };
  const next = Schema.decodeUnknownSync(Defaults)({
    ...before,
    revision,
    previous: before?.revision ?? "",
    picks: before?.picks ?? revision,
    since: before?.since ?? selectedAt,
    retired: pin ? true : before?.retired,
    roles: entries,
  });
  write(file("global.json"), next);
  const choice = current();
  if (choice?.revision !== revision) throw new Error("sessions: the saved default did not read back");
  return choice;
}

const own = (choice: Defaults, id: string) => file(choice.picks, `${encodeURIComponent(id)}.json`);
export const stored = (choice: Defaults, id: string): Local => read(own(choice, id), decodeLocal) ?? { seen: -1 };
export const save = (choice: Defaults, id: string, state: Local) => write(own(choice, id), state);

export const alike = (a: Ref, b: Ref) => a.id === b.id && provider(a.providerID) === provider(b.providerID);
export const same = (a: Ref, b: Ref) => alike(a, b) && (a.variant ?? "default") === (b.variant ?? "default");
export const exact = (a?: Ref, b?: Ref) => (a && b ? a.providerID === b.providerID && same(a, b) : a === b);
export const settled = (model: Ref, target: Ref) =>
  same(model, target) && (target.providerID === pool || model.providerID === target.providerID);
export const namesAccount = ({ model }: Target) => claude.has(model.providerID);

export const picked = ({ providerID, id, variant }: Ref, selectedAt = Date.now()): typeof Pick.Encoded => ({
  revision: crypto.randomUUID(),
  model: { providerID: provider(providerID), id, ...(variant && variant !== "default" ? { variant } : {}) },
  selectedAt,
});

export function temporary(choice: Defaults, role: Effective, model: Ref) {
  return { ...picked(model), model, temporary: { role, base: choice.roles[role].revision } };
}

const launch = Schema.is(Pick);
export function legacy(choice: Defaults, session: Routing, state: Local): Local["pick"] {
  const { pick } = state;
  if (state.observed || state.follow || (pick && !pick.standard)) return pick;
  const role = effective(recover(session));
  const { seed, since } = choice;
  if (pick && seed) return { ...pick, temporary: { role, base: seed } };
  if (session.fork) return;
  const { origin, prefer, pmSince, pinned, launchModel } = session.metadata ?? {};
  if (origin && launch(launchModel) && launchModel.temporary) return launchModel;
  if (!seed) return;
  const created = session.time?.created ?? 0;
  const fresh = origin && created > since;
  const binding = { role, base: seed };
  if (fresh && state.seen < 0 && pinned === true && session.model)
    return { ...picked(session.model, created), model: session.model, temporary: binding };
  if (role === "coordinator" && typeof pmSince === "number" && pmSince > since)
    return {
      ...picked({ providerID: pool, id: opus.modelID, variant: opus.variant }, 0),
      standard: true,
      temporary: binding,
    };
  if (fresh && typeof prefer === "string")
    return { ...picked(Model.Ref.parse(prefer), 0), standard: true, temporary: binding };
}

export function resolved(choice: Defaults, root: Routing | Effective, local?: Local): Target {
  const role = typeof root === "string" ? root : effective(recover(root));
  const entry = choice.roles[role];
  const target: Target = { ...entry, role, source: "default" };
  if (typeof root === "string") return target;
  const state = local ?? stored(choice, root.id);
  const pick = legacy(choice, root, state);
  const matches = (binding: typeof Binding.Type) => role === binding.role && entry.revision === binding.base;
  if (pick && (!pick.temporary || matches(pick.temporary))) {
    const { revision, model, selectedAt } = pick;
    return { role, revision, model, selectedAt, source: pick.temporary ? "temporary" : "pin" };
  }
  const { follow } = state;
  return follow && matches(follow) ? { ...target, revision: follow.revision, selectedAt: follow.selectedAt } : target;
}

export function remember(choice: Defaults, id: string, intent: Pick<Local, "pick" | "follow">) {
  const { seen } = stored(choice, id);
  save(choice, id, { seen, observed: true, ...intent });
}

export const busy = ({ time }: { time: { busy?: number; idle?: number } }) =>
  time.busy !== undefined && time.busy > (time.idle ?? -1);

export function hiddenRoot(store: string, id: string) {
  return opened(store, (db) => ancestors(db, [id]).some(flagged));
}

export const open = (session: Parameters<typeof eligible>[0]) =>
  eligible(session) &&
  !session.id.startsWith("ses_aut_") &&
  session.metadata?.automation === undefined &&
  !tag(session.title)?.flags.includes("refusals");

export function included(channel: string, session: Parameters<typeof eligible>[0] & { fork?: unknown }) {
  return open(session) && !(session.fork && hiddenRoot(located(channel), session.id));
}
