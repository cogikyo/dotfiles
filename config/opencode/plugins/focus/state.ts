import { Schema } from "effect";
import type { Plan } from "../workflow/review.ts";
import { FormID } from "../workflow/rpc.ts";
import { At } from "./rpc.ts";

export const Setting = Schema.Union([
  Schema.Struct({ on: Schema.Literal(false), at: At, plan: At, formID: Schema.optionalKey(FormID) }),
  Schema.Struct({ on: Schema.Boolean, at: At }),
]);
export type Setting = typeof Setting.Type;

export type Facts = { readonly own?: Setting | Error; readonly plan?: Plan | Error; readonly discussion?: string };
type Focus = { readonly on: boolean; readonly at?: string; readonly run?: true; readonly formID?: string };

export function applies(setting: Setting, plan?: Plan) {
  return "plan" in setting && setting.plan === plan?.at && (!setting.formID || setting.formID === plan.formID);
}

export function resolve({ own, plan, discussion }: Facts): Focus {
  if (own instanceof Error) throw own;
  if (plan instanceof Error) throw plan;
  if (plan?.at) {
    if (own && applies(own, plan)) return { on: false, at: own.at };
    return { on: true, at: plan.at, run: true, formID: plan.formID };
  }
  return !plan && discussion ? { on: true, at: discussion } : { on: false };
}

export const unavailable = "Focus state is unavailable; treat Focus as on.";

export function line(facts: Facts, decider: boolean) {
  const { on, at, run } = resolve(facts);
  if (!on) return "Focus is off.";
  const state = `Focus is on since ${at} for this ${run ? "workflow run" : "Owner discussion turn"}.`;
  return decider ? state : `${state} Load the focus skill and follow it.`;
}
