import { Schema } from "effect";
import { split } from "../sessions/tags.ts";
import type { Plan } from "./plan.ts";
import { At, HIDDEN } from "./rpc.ts";

export const Setting = Schema.Struct({ on: Schema.Boolean, at: At, plan: Schema.optionalKey(At) });
export type Setting = typeof Setting.Type;

export type Above = { readonly from: string; readonly title: string | null; readonly setting?: Setting | Error };
export type Facts = { readonly own?: Setting | Error; readonly plan?: Plan | Error; readonly chain: readonly Above[] };
export type Focus = { readonly on: boolean; readonly at?: string; readonly from?: string; readonly run?: true };

export function resolve({ own, plan, chain }: Facts): Focus {
  if (own instanceof Error) throw own;
  if (plan instanceof Error) throw plan;
  if (plan && (!own || Date.parse(own.at) < Date.parse(plan.at))) return { on: true, at: plan.at, run: true };
  if (own) return { on: own.on, at: own.at };
  const nearest = chain.find(({ setting }) => setting);
  if (nearest?.setting instanceof Error) {
    if (nearest.from === HIDDEN) throw new Error("the inherited Focus setting can't be read");
    throw nearest.setting;
  }
  return nearest?.setting ? { on: nearest.setting.on, at: nearest.setting.at, from: nearest.from } : { on: false };
}

const inherited = ({ plan, chain }: Facts) => resolve({ plan, chain });

export function standing(setting: Setting | Error | undefined, plan: Plan | Error | undefined) {
  if (setting === undefined || setting instanceof Error || setting.plan === undefined) return setting;
  if (plan instanceof Error) return plan;
  return setting.plan === plan?.at ? setting : undefined;
}

export const stored = ({ own }: Facts) => (own instanceof Error ? undefined : own);

export function flip(facts: Facts, on: boolean, at: string): Setting | undefined {
  const base = inherited(facts);
  if (base.on === on) return undefined;
  const own = stored(facts);
  if (own && resolve(facts).on === on) return own;
  return { on, at, ...(base.run && { plan: base.at }) };
}

const lasting = (setting: Setting | Error | undefined) =>
  setting instanceof Error || setting?.plan === undefined ? setting : undefined;
const outlasting = ({ own, chain }: Facts): Facts => ({
  own: lasting(own),
  chain: chain.map((above) => ({ ...above, setting: lasting(above.setting) })),
});

export function frees(now: Facts, then: Facts) {
  const lost = (from: Facts, to: Facts) => resolve(from).on && !resolve(to).on;
  return lost({ ...now, plan: undefined }, { ...then, plan: undefined }) || lost(outlasting(now), outlasting(then));
}

export const unavailable = "Focus state is unavailable; treat Focus as on.";

function source({ from, title }: Above) {
  if (from === HIDDEN) return "another session";
  return title ? `${JSON.stringify(split(title).plain)} (${from})` : from;
}

export function line(facts: Facts, decider: boolean) {
  const { on, at, from, run } = resolve(facts);
  if (!on) return "Focus is off.";
  const above = facts.chain.find((entry) => entry.from === from);
  const scope = run ? " for this workflow run" : above ? `, from ${source(above)}` : "";
  const state = `Focus is on since ${at}${scope}.`;
  return decider ? state : `${state} Load the focus skill and follow it.`;
}
