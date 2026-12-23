import { Schema } from "effect";
import { split, tag } from "../sessions/tags.ts";
import type { Plan } from "./plan.ts";
import { At } from "./rpc.ts";

export const Setting = Schema.Struct({ on: Schema.Boolean, at: At, plan: Schema.optionalKey(At) });
export type Setting = typeof Setting.Type;

export type Above = { readonly root: string; readonly title: string | null; readonly setting?: Setting };
export type Facts = { readonly own?: Setting; readonly plan?: Plan; readonly chain: readonly Above[] };
export type Focus = { readonly on: boolean; readonly at?: string; readonly from?: string; readonly run?: true };

export function resolve({ own, plan, chain }: Facts): Focus {
  if (plan && (!own || Date.parse(own.at) < Date.parse(plan.at))) return { on: true, at: plan.at, run: true };
  if (own) return { on: own.on, at: own.at };
  const nearest = chain.find(({ setting }) => setting);
  return nearest?.setting ? { on: nearest.setting.on, at: nearest.setting.at, from: nearest.root } : { on: false };
}

const inherited = ({ plan, chain }: Facts) => resolve({ plan, chain });

export const standing = (setting: Setting | undefined, plan: Plan | undefined) =>
  setting?.plan === undefined || setting.plan === plan?.at ? setting : undefined;

export function flip(facts: Facts, on: boolean, at: string): Setting | undefined {
  const base = inherited(facts);
  if (base.on === on) return undefined;
  if (facts.own && resolve(facts).on === on) return facts.own;
  return { on, at, ...(base.run && { plan: base.at }) };
}

export const unavailable = "Focus state is unavailable; treat Focus as on.";

function source({ root, title }: Above) {
  if (tag(title ?? undefined)?.flags.includes("refusals")) return "another session";
  return title ? `${JSON.stringify(split(title).plain)} (${root})` : root;
}

export function line(facts: Facts, decider: boolean) {
  const { on, at, from, run } = resolve(facts);
  if (!on) return "Focus is off.";
  const above = facts.chain.find(({ root }) => root === from);
  const scope = run ? " for this workflow run" : above ? `, from ${source(above)}` : "";
  const state = `Focus is on since ${at}${scope}.`;
  return decider ? state : `${state} Load the focus skill and follow it.`;
}
