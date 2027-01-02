import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { Model } from "@opencode/schema/model";
import { Schema } from "effect";
import { all, mains, pick } from "../anthropic/pool.ts";
import { keep, preserve } from "../openai/preference.ts";
import { usageProviders } from "../usage/providers.ts";
import type { Alignment } from "./align.ts";
import {
  busy,
  type Defaults,
  exact,
  hiddenRoot,
  OpenAIPin,
  picked,
  remember,
  replace,
  resolved,
  saved,
  stored,
  temporary,
} from "./choices.ts";
import { picks, pool } from "./picks.ts";
import { waiting } from "./quota.ts";
import { Effective } from "./roles.ts";
import type { api, Apply, Choice, Follow, SetDefaults } from "./rpc.ts";
import { identify, move, observe, routing } from "./switches.ts";
import { serial } from "./writes.ts";

type Listed = {
  readonly providerID: string;
  readonly id: string;
  readonly variants: readonly { readonly id: string }[];
};

type Named = Listed & { readonly name: string };

type Ref = { providerID: string; id: string; variant?: string };

type Target = { ref: Ref; intent?: Ref } | NonNullable<ReturnType<typeof lacks>>;

const refuse = <T extends string>(reason: T, text: string) => ({ reason, text });

const most = 8;

const accounts = new Set<string>(mains.map((account) => account.id));

const pooled = (list: readonly Named[]) =>
  list
    .filter((info) => accounts.has(info.providerID))
    .map(({ id, name, variants }) => ({ providerID: pool, id, name, variants }));

const aliased = (list: readonly Named[]) => [...list.filter((info) => info.providerID !== pool), ...pooled(list)];

const offered = (found: readonly Listed[]) => [
  ...new Set(found.flatMap((info) => info.variants.map((option) => option.id))),
];

function lacks(list: readonly Listed[], ref: Ref) {
  const found = list.filter((info) => info.providerID === ref.providerID && info.id === ref.id);
  if (!found.length) return refuse("model_unavailable", `${ref.providerID}/${ref.id} is not an available model`);
  const variants = offered(found);
  if (ref.variant && !variants.includes(ref.variant))
    return refuse(
      "variant_unavailable",
      `${ref.providerID}/${ref.id} has no ${ref.variant} variant; it has ${variants.join(", ") || "none"}`,
    );
  return undefined;
}

export const missing = (list: readonly Listed[], ref: Ref) => lacks(list, ref)?.text;

export async function available(ctx: Plugin.Context, tool: string, text: string, location?: { directory: string }) {
  const ref = Model.Ref.parse(text);
  const why = missing((await ctx.model.list({ location })).data, ref);
  if (why) throw new Error(`${tool}: ${why}`);
  return ref;
}

const unavailable = (list: readonly Named[], ref: Ref) => lacks(ref.providerID === pool ? pooled(list) : list, ref);

const alias = Schema.is(OpenAIPin);

export function checkDefault(list: readonly (Named & { status: string })[], ref: Ref) {
  const pin = alias(ref.providerID) ? ref.providerID : undefined;
  const model = pin ? { ...ref, providerID: usageProviders.openai.id } : ref;
  return (
    unavailable(
      list.filter((info) => info.status !== "deprecated"),
      model,
    ) ?? { model, pin }
  );
}

function next({ model, revision: token }: { model: Ref; revision: string }) {
  return {
    providerID: model.providerID,
    modelID: model.id,
    ...(model.variant ? { variant: model.variant } : {}),
    revision: token,
  };
}

async function applied(alignment: Alignment, choice: Defaults) {
  const forecasts = new Map<string, ReturnType<Alignment["account"]>>();
  const read = async (role: Effective) => {
    const target = resolved(choice, role);
    const { revision, ...model } = next(target);
    const account = await forecasts.getOrInsertComputed(revision, () => alignment.account(choice, target));
    return { ...model, providerID: target.openai ?? model.providerID, ...(account && { account }) };
  };
  const [owner, coordinator, maintainer, contributor] = await Promise.all(Effective.literals.map(read));
  return { active: true as const, revision: choice.revision, roles: { owner, coordinator, maintainer, contributor } };
}

export async function roleDefaults(alignment: Alignment, roots: readonly string[]) {
  await alignment.ready();
  if (!alignment.supported()) return null;
  let choice = saved();
  let sessions: Awaited<ReturnType<Alignment["managed"]>> = [];
  if (choice && roots.length) {
    sessions = await alignment.managed(roots);
    choice = saved();
  }
  if (choice === null) return null;
  if (!choice) return { active: false } as const;
  const entries = sessions.map((session) => {
    const target = resolved(choice, session);
    return [session.id, { ...next(target), ...(target.source === "pin" && { pinned: true as const }) }] as const;
  });
  return { ...(await applied(alignment, choice)), next: Object.fromEntries(entries) };
}

export async function orchestratorDefault(alignment: Alignment, roots: readonly string[]) {
  const result = await roleDefaults(alignment, roots);
  if (!result?.active) return result;
  const entries = Object.entries(result.next).map(([id, { pinned, ...model }]) => [id, model]);
  return {
    active: true as const,
    revision: result.revision,
    ...result.roles.contributor,
    next: Object.fromEntries(entries),
  };
}

function repeated(before: Defaults, input: typeof SetDefaults.Type) {
  if (before.previous !== input.expectedRevision) return false;
  return Effective.literals.every((role) => {
    const entry = before.roles[role];
    if (!input.roles.includes(role)) return entry.revision !== input.revision;
    return (
      entry.revision === input.revision &&
      (entry.openai ?? entry.model.providerID) === input.providerID &&
      entry.model.id === input.modelID &&
      entry.model.variant === input.variant
    );
  });
}

async function apply(ctx: Plugin.Context, alignment: Alignment, input: typeof SetDefaults.Type, legacy = false) {
  await alignment.ready();
  if (!alignment.supported() || (legacy && saved()))
    return refuse("unsupported", "Use the Dashboard role defaults on this host.");
  const { providerID, modelID, variant, roles, expectedRevision, revision } = input;
  const list = (await ctx.model.list({ types: ["chat"] })).data;
  const before = saved();
  if (before === null || (legacy && before)) return refuse("unsupported", "The default cannot be set here.");
  if (before?.revision === revision && repeated(before, input)) return before;
  if (
    (before?.revision ?? "") !== expectedRevision ||
    revision === expectedRevision ||
    (!before && roles.length !== Effective.literals.length) ||
    (before && Object.values(before.roles).some((entry) => entry.revision === revision))
  )
    return refuse("stale", "Refresh the Dashboard before setting role defaults.");
  const selected = checkDefault(list, { providerID, id: modelID, ...(variant ? { variant } : {}) });
  if ("reason" in selected) return selected;
  if (before?.retired || selected.pin) preserve(ctx.app.channel, before);
  const choice = replace(before, selected.model, revision, selected.pin, roles);
  void alignment.sweep();
  return choice;
}

export async function setRoleDefaults(
  ctx: Plugin.Context,
  alignment: Alignment,
  input: typeof SetDefaults.Type,
  context: RpcCallContext<(typeof api)["methods"]["setRoleDefaults"]>,
) {
  const choice = await apply(ctx, alignment, input);
  if ("reason" in choice) return context.error(choice.reason, `sessions: ${choice.text}`, {});
  return applied(alignment, choice);
}

export async function setOrchestratorDefault(
  ctx: Plugin.Context,
  alignment: Alignment,
  input: typeof Apply.Type,
  context: RpcCallContext<(typeof api)["methods"]["setOrchestratorDefault"]>,
) {
  const choice = await apply(ctx, alignment, { ...input, roles: Effective.literals }, true);
  if ("reason" in choice) return context.error(choice.reason, `sessions: ${choice.text}`, {});
  const target = resolved(choice, "contributor");
  return { active: true as const, ...next(target), providerID: target.openai ?? target.model.providerID, next: {} };
}

type Source = { caller: string } | { store: string; supported: () => boolean; expectedRevision?: string };

async function inspect(ctx: Plugin.Context, sessionID: string, store?: string) {
  const session = await ctx.session.get({ sessionID });
  if (session.parentID) return refuse("child_session", `${sessionID} is a child session; lanes route child models`);
  if (store && hiddenRoot(store, sessionID)) return refuse("refusals", `${sessionID} is hidden by the refusals flag`);
  const mode = routing(ctx, session);
  if (mode === "plain") return { session, mode };
  const before = saved();
  if (!before || mode === "excluded") return refuse("stale", `${sessionID} has no available role default`);
  await observe(ctx, before, session);
  return { session, mode };
}

export async function followDefault(
  ctx: Plugin.Context,
  store: string,
  alignment: Alignment,
  { sessionID, revision, expectedRevision }: typeof Follow.Type,
  context: RpcCallContext<(typeof api)["methods"]["followDefault"]>,
) {
  await alignment.ready();
  await identify(ctx, sessionID);
  return serial(sessionID, async () => {
    const result = await inspect(ctx, sessionID, store);
    if ("reason" in result) return context.error(result.reason, `sessions: ${result.text}`, { sessionID });
    const { session } = result;
    const stale = () => context.error("stale", "sessions: the model choice changed", { sessionID });
    const choice = saved();
    if (result.mode === "plain" || !choice || !alignment.supported() || expectedRevision === revision) return stale();
    const chosen = resolved(choice, session);
    if (chosen.revision === revision && stored(choice, sessionID).follow?.previous === expectedRevision)
      return next(chosen);
    if (chosen.revision !== expectedRevision) return stale();
    if (chosen.source !== "pin") return context.error("not_pinned", "sessions: this session has no pin", { sessionID });
    const { role } = chosen;
    const base = choice.roles[role].revision;
    if (base === revision) return stale();
    keep(ctx.app.channel, session, choice);
    remember(choice, sessionID, {
      follow: { role, base, revision, previous: expectedRevision, selectedAt: Date.now() },
    });
    await alignment.role(sessionID);
    const latest = saved();
    const target = latest && resolved(latest, session);
    return target?.revision === revision ? next(target) : stale();
  });
}

export async function select(
  ctx: Plugin.Context,
  sessionID: string,
  target: (list: readonly Named[]) => Target | Promise<Target>,
  source: Source,
) {
  await identify(ctx, sessionID);
  return serial(sessionID, async () => {
    const list = (await ctx.model.list()).data;
    const selected = await target(list);
    if ("reason" in selected) return selected;
    const { ref, intent = ref } = selected;
    const refusal = lacks(list, ref);
    if (refusal) return refusal;
    const lab = "store" in source;
    const result = await inspect(ctx, sessionID, lab ? source.store : undefined);
    if ("reason" in result) return result;
    const { session } = result;
    const choice = result.mode === "plain" ? undefined : saved();
    if (!choice && result.mode !== "plain") return refuse("stale", "The role defaults are unavailable.");
    const chosen = choice && resolved(choice, session);
    if (lab) {
      const revision = chosen?.revision ?? "";
      const { expectedRevision = source.supported() ? "" : revision } = source;
      if (expectedRevision !== revision) return refuse("stale", `${sessionID} has a different model choice now`);
    } else {
      if (chosen?.source === "pin")
        return refuse("stale", `Cullyn pinned ${sessionID}. He can change it on Lab or in the terminal.`);
      if (waiting(session)) return refuse("stale", "Only Cullyn can switch a session waiting for a usage reset.");
    }
    if (!choice || !chosen) {
      await ctx.session.switchModel({ sessionID, model: ref });
      return { session, ref };
    }
    keep(ctx.app.channel, session, choice);
    const retain = lab && exact(chosen.model, intent);
    const selection = retain
      ? { ...picked(intent, chosen.selectedAt), model: chosen.model }
      : lab
        ? picked(intent)
        : temporary(choice, chosen.role, intent);
    remember(choice, sessionID, { pick: selection });
    if (resolved(choice, session).revision !== selection.revision)
      return refuse("stale", "The model choice did not read back");
    if (!retain && !busy(session) && !session.revert) await move(ctx, choice, session, ref);
    return { session, ref };
  });
}

export async function models(ctx: Plugin.Context) {
  const list = (await ctx.model.list()).data;
  const view = aliased(list);
  return picks.flatMap((option) => {
    const found = view.filter((info) => info.providerID === option.providerID && info.id === option.modelID);
    const variants = offered(found);
    return variants.includes(option.variant) && variants.length <= most ? [{ ...option, variants }] : [];
  });
}

const entries = 200;

const slug = /^[a-z0-9._-]{1,64}$/;

const effort = /^[a-z0-9_-]{1,32}$/;

const fits = (name: string) =>
  name.isWellFormed() && !/^\p{White_Space}*$/u.test(name) && /^.{0,64}$/su.test(name) && !/\p{Cc}/u.test(name);

export async function catalog(ctx: Plugin.Context) {
  const list = (await ctx.model.list()).data;
  const view = aliased(list).filter((info) => !accounts.has(info.providerID));
  const found = Map.groupBy(view, (info) => `${info.providerID}/${info.id}`).values();
  return [...found]
    .flatMap((group) => {
      const [{ providerID, id: modelID, name }] = group;
      if (!slug.test(providerID) || !slug.test(modelID)) return [];
      const variants = offered(group);
      return [
        {
          providerID,
          modelID,
          name: fits(name) ? name : modelID,
          variants: variants.length > most ? [] : variants.filter((variant) => effort.test(variant)),
        },
      ];
    })
    .toSorted((left, right) => left.providerID.localeCompare(right.providerID) || left.name.localeCompare(right.name))
    .slice(0, entries);
}

export async function setModel(
  ctx: Plugin.Context,
  store: string,
  { ready, supported }: Alignment,
  { sessionID, providerID, modelID, variant, expectedRevision }: typeof Choice.Type,
  context: RpcCallContext<(typeof api)["methods"]["setModel"]>,
) {
  await ready();
  const ref = { providerID, id: modelID, ...(variant ? { variant } : {}) };
  const result = await select(
    ctx,
    sessionID,
    async (list) => {
      if (providerID !== pool) return { ref };
      const eligible = all.filter((account) => !lacks(list, { ...ref, providerID: account.id }));
      if (!eligible.length) return lacks(pooled(list), ref)!;
      const { anchor } = await pick(modelID, eligible);
      return { ref: { ...ref, providerID: anchor }, intent: ref };
    },
    { store, supported, expectedRevision },
  );
  if ("reason" in result) return context.error(result.reason, `sessions: ${result.text}`, { sessionID });
  return result.ref;
}
