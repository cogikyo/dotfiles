import type { Plugin } from "@opencode/plugin";

export type Plan = { readonly at: string };

export async function running(_ctx: Plugin.Context, _rootIDs: readonly string[]): Promise<ReadonlyMap<string, Plan>> {
  return new Map();
}
