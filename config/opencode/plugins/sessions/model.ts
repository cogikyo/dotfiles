import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { Model } from "@opencode/schema/model";
import { Schema } from "effect";
import { all, mains, pick } from "../anthropic/pool.ts";
import { preserve } from "../openai/preference.ts";
import { usageProviders } from "../usage/providers.ts";
import type { Alignment } from "./align.ts";
import {
  busy,
  current,
  type Default,
  hiddenRoot,
  identify,
  managed,
  observe,
  OpenAIPin,
  remember,
  replace,
  resolved,
  saved,
} from "./choices.ts";
import { picks, pool } from "./picks.ts";
import { waiting } from "./quota.ts";
import type { api, Apply, Choice } from "./rpc.ts";
import { tag } from "./tags.ts";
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

export async function available(ctx: Plugin.Context, tool: string, text: string) {
  const ref = Model.Ref.parse(text);
  const why = missing((await ctx.model.list()).data, ref);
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

const globalChoice = (choice: Default) => ({
  ...next(choice),
  providerID: choice.openai ?? choice.model.providerID,
});

export async function orchestratorDefault(alignment: Alignment, roots: readonly string[]) {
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
  const account = await alignment.account(choice);
  return {
    active: true as const,
    ...globalChoice(choice),
    ...(account && { account }),
    next: Object.fromEntries(sessions.map(({ id, launch }) => [id, next(resolved(choice, id, launch))])),
  };
}

const write = Symbol.for("opencode.sessions.default");

export async function setOrchestratorDefault(
  ctx: Plugin.Context,
  alignment: Alignment,
  { providerID, modelID, variant, expectedRevision, revision: generation }: typeof Apply.Type,
  context: RpcCallContext<(typeof api)["methods"]["setOrchestratorDefault"]>,
) {
  await alignment.ready();
  if (!alignment.supported())
    return context.error("unsupported", "sessions: this host cannot switch a session's model", {});
  const ref = { providerID, id: modelID, ...(variant ? { variant } : {}) };
  const selected = checkDefault((await ctx.model.list({ types: ["chat"] })).data, ref);
  if ("reason" in selected) return context.error(selected.reason, `sessions: ${selected.text}`, {});
  return serial(write, async () => {
    const before = saved();
    if (before === null || expectedRevision !== (before?.revision ?? "") || generation === expectedRevision)
      return context.error("stale", "sessions: the root default changed", {});
    if (before?.openai || selected.pin) preserve(ctx.app.channel, before);
    const choice = replace(before, selected.model, generation, selected.pin);
    void alignment.sweep();
    return { active: true as const, ...globalChoice(choice), next: {} };
  });
}

type Source = { caller: string } | { store: string; supported: () => boolean; expectedRevision?: string };

function hidden(source: Source, session: { id: string; title?: string }) {
  return "caller" in source
    ? session.id !== source.caller && tag(session.title)?.flags.includes("refusals")
    : hiddenRoot(source.store, session.id);
}

export async function select(
  ctx: Plugin.Context,
  sessionID: string,
  target: (list: readonly Named[]) => Target | Promise<Target>,
  source: Source,
) {
  await identify(ctx, sessionID);
  return serial(sessionID, async () => {
    const session = await ctx.session.get({ sessionID });
    if (session.parentID) return refuse("child_session", `${sessionID} is a child session; lanes route child models`);
    if (hidden(source, session)) return refuse("refusals", `${sessionID} is hidden from agents by the refusals flag`);
    if ("caller" in source && waiting(session))
      return refuse("stale", "Only Cullyn can switch a session waiting for a usage reset.");
    const list = (await ctx.model.list()).data;
    const selected = await target(list);
    if ("reason" in selected) return selected;
    const { ref, intent = ref } = selected;
    const refusal = lacks(list, ref);
    if (refusal) return refusal;
    const choice = managed(ctx, session) ? current() : undefined;
    const chosen = choice && (await observe(ctx, choice, session));
    if ("store" in source) {
      const revision = chosen?.revision ?? "";
      const { expectedRevision = source.supported() ? "" : revision } = source;
      if (expectedRevision !== revision) return refuse("stale", `${sessionID} has a different model choice now`);
    }
    if (choice) {
      remember(ctx, choice, sessionID, intent);
      if (busy(session) || session.revert) return { session, ref };
    }
    await ctx.session.switchModel({ sessionID: session.id, model: ref });
    if (choice && intent.providerID === pool && !accounts.has(ref.providerID)) await observe(ctx, choice, session, ref);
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
