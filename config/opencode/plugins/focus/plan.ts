import type { Plugin } from "@opencode/plugin";
import { located } from "../mail/store.ts";
import { focusPlans } from "../workflow/review.ts";

export type Plan = { readonly at: string };

export async function running(
  ctx: Plugin.Context,
  rootIDs: readonly string[],
): Promise<ReadonlyMap<string, Plan | Error>> {
  return focusPlans(located(ctx.app.channel), rootIDs);
}
