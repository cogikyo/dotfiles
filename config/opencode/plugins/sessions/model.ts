import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { Model } from "@opencode/schema/model";
import { all, mains, pick } from "../anthropic/pool.ts";
import { opened } from "../mail/store.ts";
import { picks, pool } from "./picks.ts";
import { conceal, type Link } from "./query.ts";
import type { api, Choice } from "./rpc.ts";

type Listed = {
  readonly providerID: string;
  readonly id: string;
  readonly variants: readonly { readonly id: string }[];
};

type Named = Listed & { readonly name: string };

type Ref = { providerID: string; id: string; variant?: string };

type Refusal = {
  reason: "child_session" | "refusals" | "model_unavailable" | "variant_unavailable";
  text: string;
};

const refuse = (reason: Refusal["reason"], text: string): Refusal => ({ reason, text });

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

export async function select(
  ctx: Plugin.Context,
  sessionID: string,
  target: (list: readonly Named[]) => Ref | Refusal | Promise<Ref | Refusal>,
  hidden: (session: { id: string; title?: string }) => boolean,
) {
  const session = await ctx.session.get({ sessionID });
  if (session.parentID) return refuse("child_session", `${sessionID} is a child session; lanes route child models`);
  if (hidden(session)) return refuse("refusals", `${sessionID} is hidden from agents by the refusals flag`);
  const list = (await ctx.model.list()).data;
  const ref = await target(list);
  if ("reason" in ref) return ref;
  const refusal = lacks(list, ref);
  if (refusal) return refusal;
  await ctx.session.switchModel({ sessionID: session.id, model: ref });
  return { session, ref };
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

const linked = (store: string) =>
  opened(store, (db) =>
    db.query<Link, []>("SELECT id, parent_id AS parent, fork_session_id AS fork, title FROM session_v2").all(),
  );

export async function setModel(
  ctx: Plugin.Context,
  store: string,
  { sessionID, providerID, modelID, variant }: typeof Choice.Type,
  context: RpcCallContext<(typeof api)["methods"]["setModel"]>,
) {
  const ref = { providerID, id: modelID, ...(variant ? { variant } : {}) };
  const result = await select(
    ctx,
    sessionID,
    async (list) => {
      if (providerID !== pool) return ref;
      const refusal = lacks(pooled(list), ref);
      if (refusal) return refusal;
      const eligible = all.filter((account) => !lacks(list, { ...ref, providerID: account.id }));
      return { ...ref, providerID: (await pick(modelID, eligible)).account.id };
    },
    (session) => conceal(linked(store)).has(session.id),
  );
  if ("reason" in result) return context.error(result.reason, `sessions: ${result.text}`, { sessionID });
  return result.ref;
}
