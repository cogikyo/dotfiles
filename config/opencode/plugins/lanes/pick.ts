import path from "node:path";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { anchor as rootAccount, ranked, reopens, staleAfter, survey } from "../anthropic/pool.ts";
import { Model } from "@opencode/schema/model";
import { Schema } from "effect";
import { survey as codex } from "../openai/pool.ts";
import { cogikyoFirst, preferred } from "../openai/preference.ts";
import { missing } from "../sessions/model.ts";
import { fallback as picks, pool } from "../sessions/picks.ts";
import { inspectProviderCache, type ProviderCacheView } from "../usage/cache.ts";
import { freeBlock, freeRoutes, readFree } from "../usage/free.ts";
import { usageProviders, type UsageProviderSpec } from "../usage/providers.ts";
import { Time } from "../usage/rpc.ts";
import { formatProximity } from "../usage/status.ts";
import { freshHistory } from "./history.ts";
import type { Card } from "./step.ts";

export type Ref = { providerID: string; id: string; variant?: string };

const ids = picks.map(({ modelID }) => modelID);
const known = new Set<string>(ids);
export const Fallback = Schema.Array(Schema.Literals(ids));
export type Policy = readonly string[];

export const policy = (value: unknown, allowed?: Policy): Policy => {
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === "string")) return [];
  const kept = value.filter((id) => known.has(id));
  return allowed ? kept.filter((id) => allowed.includes(id)) : kept;
};

export type Resolved = { model: string; note?: string; anchor?: Ref; fallback: Policy };

export type Launch = {
  model?: string;
  card?: Card;
  fallback?: Policy;
  resume?: { current?: Ref; stored?: Ref; running?: boolean; pinned?: boolean };
};

type Listed = Parameters<typeof missing>[0][number] & {
  readonly family?: string;
  readonly status: string;
  readonly time: { readonly released: number };
};

type Room = { label: string; left: number; reset?: number };

type Reading = {
  ref: Ref;
  spent?: string;
  inactive?: boolean;
  reset?: number;
  room?: Room;
  roomAt?: number;
  unsure?: string;
  notes: string[];
};

export const routing = path.join(import.meta.dirname, "..", "..", "collab", "ROUTING.md");

export const format = (ref: Ref) => `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`;

const accounts = new Set<string>(Object.values(claudeAccounts).map(({ id }) => id));

const route = (ref: Ref) => `${ref.providerID}/${ref.id}`;

const free = (ref?: Ref) => Boolean(ref && freeRoutes.has(route(ref)));

const pinned = (ref?: Ref) => ref && (accounts.has(ref.providerID) || free(ref));

export const pooled = (providerID: string) => (accounts.has(providerID) ? pool : providerID);

export async function restrict(
  store: string,
  parentID: string,
  agent: string,
  fallback?: Policy,
  signal?: AbortSignal,
) {
  if (!agent.startsWith("review/")) return fallback;
  if (!fallback?.length) return [];
  const built = (await freshHistory(store, parentID, signal)).filter((row) => row.agent?.startsWith("build/"));
  if (!built.length || built.some((row) => !row.model)) return [];
  return fallback.filter((id) => !built.some((row) => row.model === id));
}

const hourly = { [claudeAccounts.trend.id]: 90 };

const own = /^(?:composer|grok)-|^(?:auto|default)$/u;

const pointer = `${routing} says which model, effort, and seat count fit the task`;

const age = (ms: number) => `${Math.round(ms / 60_000)}m old`;

const when = (reset: number | undefined, now = Date.now()) =>
  reset === undefined || !Number.isFinite(reset) ? undefined : formatProximity(reset - now);

const resetting = (reset: number | undefined, now?: number) => {
  const at = when(reset, now);
  return at ? `, resetting ${at}` : "";
};

const describe = (room: Room, now?: number) =>
  `${room.label} ${Math.round(room.left)}% left${resetting(room.reset, now)}`;

function doubt({ issue, ageMS, windows }: ProviderCacheView, staleAfterMS: number) {
  if (ageMS !== undefined && ageMS > staleAfterMS) return `is stale (${age(ageMS)})`;
  if (issue && !(issue === "error" && ageMS !== undefined && windows.length)) return `is unusable (${issue})`;
}

async function claude(ref: Ref, models?: readonly Listed[]): Promise<Reading> {
  const now = Date.now();
  const only = ref.providerID === pool ? undefined : ref.providerID;
  const surveyed = await survey(ref.id, now, hourly);
  const list = surveyed.filter(
    ({ id }) => (!only || id === only) && (!models || !missing(models, { ...ref, providerID: id })),
  );
  if (!list.length) return { ref, spent: `no account lists ${format(ref)}`, notes: [] };
  const active = list.filter((account) => !account.inactive);
  if (!active.length) {
    return {
      ref,
      spent: only ? `${only} is inactive` : "every Claude account is inactive",
      inactive: true,
      notes: [],
    };
  }
  const stale = active
    .filter((account) => account.age !== undefined && account.age > staleAfter)
    .map((account) => `${account.id} ${age(account.age!)}`);
  const notes = stale.length ? [`lanes: Claude usage is stale (${stale.join(", ")}); skipping those readings.`] : [];
  const [account] = ranked(active);
  if (!account) {
    const first = active.toSorted((a, b) => reopens(a) - reopens(b))[0];
    const at = when(reopens(first), now);
    return {
      ref: { ...ref, providerID: first.id },
      spent: only
        ? `${only} is capped for ${ref.id}${resetting(reopens(first), now)}`
        : `every Claude account is capped for ${ref.id}${at ? `; the first reopens ${at}` : ""}`,
      notes,
    };
  }
  const room = account.headroom && { ...account.headroom, label: `${account.id} ${account.headroom.label}` };
  const why = doubt(await inspectProviderCache(account.id, staleAfter), staleAfter);
  return {
    ref: { ...ref, providerID: account.id },
    room,
    roomAt: account.roomAt,
    unsure: why && `${account.id} usage ${why}`,
    notes,
  };
}

async function windowed(
  spec: UsageProviderSpec,
  ref: Ref,
  required: readonly string[],
  only?: string,
): Promise<Reading> {
  const open = (why: string): Reading => ({
    ref,
    notes: [`lanes: ${spec.label} usage ${why}; treating ${only ? `the ${only} pool` : "it"} as open.`],
  });
  const view = await inspectProviderCache(spec.id, spec.staleAfterMS);
  const why = doubt(view, spec.staleAfterMS);
  if (why) return { ...open(why), unsure: `${spec.label} usage ${why}` };
  const { windows } = view;
  const rooms = windows
    .filter((window) => (!only || window.label === only) && !window.postReset && window.usedPercent !== undefined)
    .map((window) => ({
      label: `${spec.label} ${window.label}`,
      left: 100 - window.usedPercent!,
      reset: window.resetAt ? Date.parse(window.resetAt) : undefined,
    }))
    .toSorted((a, b) => a.left - b.left);
  const [tightest] = rooms;
  if (tightest && tightest.left <= 0)
    return {
      ref,
      spent: `the ${tightest.label} ${only ? "pool" : "window"} is spent for ${ref.id}${resetting(tightest.reset)}`,
      reset: view.issue
        ? undefined
        : Math.max(...rooms.filter((room) => room.left <= 0).map((room) => room.reset ?? Infinity)),
      notes: [],
    };
  const gaps = required.filter((tag) => windows.find((window) => window.label === tag)?.usedPercent === undefined);
  if (gaps.length) return { ...open(`has no ${gaps.join("/")} window`), room: tightest };
  const roomAt = tightest && !view.issue && !windows.some((window) => window.postReset) ? view.fetchedAt : undefined;
  return { ref, room: tightest, roomAt, notes: [] };
}

function cursor(ref: Ref) {
  const window = own.test(ref.id) ? "C" : "O";
  return windowed(usageProviders.cursor, ref, [window], window);
}

const latestRoom = (list: readonly { roomAt?: number }[]) =>
  Math.max(0, ...list.map((entry) => entry.roomAt ?? 0)) || undefined;

async function openai(ref: Ref): Promise<Reading> {
  const list = await codex();
  const best = cogikyoFirst() ? preferred(list) : list.find((account) => account.open);
  if (!best) {
    const reset = earliest(list);
    return { ref, spent: `no OpenAI login is open${resetting(reset)}`, reset, notes: [] };
  }
  const { label, left, tightest } = best;
  const roomAt = latestRoom(list);
  if (!tightest) return { ref, roomAt, notes: [`lanes: ${label} usage is unknown; treating it as open.`] };
  return { ref, roomAt, room: { label: `${label} ${tightest.label}`, left, reset: tightest.reset }, notes: [] };
}

const readers: Partial<Record<string, (ref: Ref) => Promise<Reading>>> = {
  [pool]: claude,
  [usageProviders.cursor.id]: cursor,
  [usageProviders.agy.id]: (ref) => windowed(usageProviders.agy, ref, ["H", "W"]),
  [usageProviders.xai.id]: (ref) => windowed(usageProviders.xai, ref, ["W"]),
  [usageProviders.openai.id]: openai,
  [usageProviders.opencodeGo.id]: (ref) => windowed(usageProviders.opencodeGo, ref, []),
};

export function unavailable(models: Parameters<typeof missing>[0], ref: Ref) {
  const view =
    ref.providerID === pool
      ? models.map(({ providerID, id, variants }) => ({ providerID: pooled(providerID), id, variants }))
      : models;
  return missing(view, ref);
}

const valid = Schema.is(Time);

function earliest(choices: readonly { reset?: number }[]) {
  const now = Date.now();
  const resets = choices.flatMap(({ reset }) => (valid(reset) && reset > now ? [reset] : []));
  return resets.length ? Math.min(...resets) : undefined;
}

type Candidate = { providerID: string; modelID: string; variant?: string };

export async function candidate(models: readonly Listed[], choice: Candidate, target: "root" | "child") {
  const { providerID, modelID: id, variant } = choice;
  const ref = { providerID, id, variant };
  const listed = models.filter((info) => info.status !== "deprecated");
  if (unavailable(listed, ref)) return {};
  if (ref.providerID !== pool) {
    const reading = accounts.has(providerID) ? await claude(ref, listed) : await readers[providerID]?.(ref);
    return { open: reading?.spent ? undefined : ref, reset: reading?.reset, roomAt: reading?.roomAt };
  }
  if (target === "child") {
    const reading = await claude(ref, listed);
    return { open: reading.spent ? undefined : reading.ref };
  }
  const eligible = (await survey(ref.id, Date.now(), hourly)).filter(
    (account) => !account.inactive && !missing(listed, { ...ref, providerID: account.id }),
  );
  const [account] = ranked(eligible, "root");
  return {
    open: account && { ...ref, providerID: rootAccount(eligible, account) },
    serving: account?.id,
    roomAt: latestRoom(eligible),
    reset: earliest(eligible.map((item) => ({ reset: reopens(item) }))),
  };
}

export async function alternatives(models: readonly Listed[], tried: ReadonlySet<string>, target: "root" | "child") {
  const choices = await Promise.all(
    picks.filter(({ modelID }) => !tried.has(modelID)).map((choice) => candidate(models, choice, target)),
  );
  return {
    open: choices.flatMap(({ open, roomAt }) => (open ? [{ model: open, roomAt }] : [])),
    reset: earliest(choices),
  };
}

function chosen({ ref, room, notes }: Reading, lead: readonly string[] = []) {
  const lines = room ? [...lead, ...notes, `lanes: ${describe(room)}.`] : [...lead, ...notes];
  return { model: format(ref), note: lines.join("\n") || undefined };
}

function backup(ref: Ref, models: readonly Listed[]) {
  if (pooled(ref.providerID) !== pool) return undefined;
  const spare = { ...ref, providerID: usageProviders.cursor.id };
  if (!missing(models, spare)) return spare;
  const bare = { providerID: spare.providerID, id: ref.id };
  return missing(models, bare) ? undefined : bare;
}

export async function nextChild(
  ref: Ref,
  models: readonly Listed[],
  tried: ReadonlySet<string>,
  fallback: Policy,
): Promise<Ref | undefined> {
  if (!fallback.length || free(ref)) return;
  const spare = backup(
    ref,
    models.filter((info) => info.status !== "deprecated"),
  );
  if (spare && !(await cursor(spare)).spent) return spare;
  const { open } = await alternatives(models, tried, "child");
  return open.find(({ model }) => fallback.includes(model.id))?.model;
}

async function options(models: readonly Listed[], skip: readonly Ref[]) {
  const now = Date.now();
  const refs = new Map<string, Ref>();
  const families = new Set<string>();
  for (const { providerID, id, family } of models.toSorted((a, b) => b.time.released - a.time.released)) {
    const ref = { providerID: pooled(providerID), id };
    if (free(ref)) continue;
    const kin = family && `${ref.providerID}/${family}`;
    if (kin && families.has(kin) && !refs.has(format(ref))) continue;
    if (kin) families.add(kin);
    if (!skip.some((taken) => taken.providerID === ref.providerID && taken.id === ref.id)) refs.set(format(ref), ref);
  }
  const read = await Promise.all(
    [...refs.values()].map(async (ref) => ({
      ref,
      reading: ref.providerID === pool ? await claude(ref, models) : await readers[ref.providerID]?.(ref),
    })),
  );
  const open = read
    .filter(({ reading }) => !reading?.spent)
    .toSorted((a, b) => (b.reading?.room?.left ?? -1) - (a.reading?.room?.left ?? -1));
  const groups = Map.groupBy(open, ({ reading }) =>
    !reading
      ? "usage untracked"
      : reading.unsure
        ? reading.unsure
        : reading.room
          ? describe(reading.room, now)
          : "usage unknown",
  );
  return [...groups].map(([text, items]) => `- ${items.map(({ ref }) => format(ref)).join(", ")}: ${text}`);
}

async function choose(
  ref: Ref,
  models: readonly Listed[],
  fallback: Policy,
  fixed = false,
): Promise<Pick<Resolved, "model" | "note"> | { error: string }> {
  if (free(ref)) {
    const block = freeBlock(await readFree(), route(ref));
    return block
      ? { error: `lanes: ${format(ref)} not dispatched: ${block}. Skip only if optional. No paid fallback.` }
      : { model: format(ref) };
  }
  const first = pooled(ref.providerID) === pool ? await claude(ref, models) : await readers[ref.providerID]?.(ref);
  if (!first) return { model: format(ref) };
  if (!first.spent) return chosen(first);
  let why = first.spent;
  let inactive = first.inactive;
  if (accounts.has(ref.providerID) && !fixed) {
    const other = await claude({ ...ref, providerID: pool }, models);
    if (!other.spent) return chosen(other, [`lanes: ${why}; using ${format(other.ref)}.`]);
    why = other.spent;
    inactive = other.inactive;
  }
  const next = await nextChild(ref, models, new Set([ref.id]), fallback);
  if (!next) {
    return {
      error: `lanes: ${format(ref)} ${inactive ? "is inactive" : "is capped"}: ${why}. No permitted fallback is open.`,
    };
  }
  return { model: format(next), note: `lanes: ${why}; using ${format(next)}.` };
}

const keep = ({ step, token }: Card) =>
  ` The user pinned step ${step} to ${token}. Wait for that pick or ask them to replace it.`;
const rename = (card: Card) =>
  card.pinned ? keep(card) : ` Give step ${card.step} a new lane name with workflow({ change }).`;
const reseat = ({ card, resume }: Launch) =>
  card?.pinned
    ? keep(card)
    : card
      ? ` Give step ${card.step} another seat${resume ? " and a new lane name" : ""} with workflow({ change }).`
      : "";

function resumed({ resume, card }: Launch, asked: Ref | undefined, fallback: Policy) {
  if (!resume) return asked;
  const current = resume.current ?? (resume.stored?.providerID === pool ? undefined : resume.stored);
  if (!current) return { error: `lanes: cannot resume a lane with an unknown model.${card ? rename(card) : ""}` };
  const ref =
    asked && (!card?.pinned || asked.providerID === pool) && pooled(asked.providerID) === pooled(current.providerID)
      ? { ...asked, providerID: current.providerID }
      : (asked ?? current);
  if (
    ref.providerID !== current.providerID ||
    ((!fallback.length || resume.running) && format(ref) !== format(current))
  )
    return {
      error: `lanes: cannot change this lane from ${format(current)} to ${format(ref)} on resume.${card ? rename(card) : ""}`,
    };
  return ref;
}

function preference({ model, card, resume }: Launch, models: readonly Listed[]): Ref | { error: string } | undefined {
  const asked = card?.pinned ? card.token : (model ?? (resume ? undefined : card?.token));
  if (!asked) return;
  const source = model ? "lanes: `model`" : `Step ${card!.step}'s card model`;
  let ref: Ref;
  try {
    ref = Model.Ref.parse(asked);
  } catch {
    return { error: `${source} \`${asked}\` is not \`provider/model#variant\`; ${pointer}.` };
  }
  const why = unavailable(models, ref);
  if (why)
    return {
      error: `${source} \`${asked}\` is unusable: ${why}.${card?.pinned ? keep(card) : model ? ` ${pointer}.` : " Change the seat with workflow({ change })."}`,
    };
  return ref;
}

function request(launch: Launch, listed: readonly Listed[]) {
  const anchor = preference(launch, listed);
  if (anchor && "error" in anchor) return anchor;
  const { resume } = launch;
  const fallback =
    launch.card?.pinned || pinned(anchor) || pinned(resume?.stored) || free(resume?.current)
      ? []
      : (launch.fallback ?? ids);
  const effective = resume?.pinned ? [] : fallback;
  const ref = resumed(launch, anchor, effective);
  if (!ref) return { error: `lanes: pass \`model\` as \`provider/model#variant\`; ${pointer}.` };
  if ("error" in ref) return ref;
  return { anchor, ref, fallback, effective };
}

export async function pick(launch: Launch, models: readonly Listed[]): Promise<Resolved | { error: string }> {
  const listed = models.filter((info) => info.status !== "deprecated");
  const seat = request(launch, listed);
  if ("error" in seat) return seat;
  const { anchor, ref, fallback, effective } = seat;
  const { resume } = launch;
  if (resume) {
    if (resume.running) return { model: format(ref), fallback };
    if (free(resume.stored) && !free(ref))
      return { error: `lanes: cannot resume a free lane on ${format(ref)}.${reseat(launch)}` };
    const why = unavailable(listed, ref);
    if (why) return { error: `lanes: cannot resume ${format(ref)}: ${why}.${reseat(launch)}` };
  }
  const picked = await choose(ref, listed, effective, launch.card?.pinned && anchor?.providerID !== pool);
  if (!("error" in picked)) return { ...picked, fallback, ...(!resume && { anchor }) };
  if (resume || launch.card?.pinned || launch.fallback || pinned(anchor))
    return { error: `${picked.error}${reseat(launch)}` };
  const spare = backup(ref, listed);
  const open = await options(listed, spare ? [ref, spare] : [ref]);
  return {
    error: [
      picked.error,
      `Pass another \`model\`; ${pointer}.`,
      ...(open.length ? ["Pools with headroom:", ...open] : ["No other pool has headroom."]),
    ].join("\n"),
  };
}
