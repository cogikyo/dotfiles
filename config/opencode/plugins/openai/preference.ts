import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { usageProviders } from "../usage/providers.ts";
import type { survey } from "./pool.ts";

export function cogikyoFirst() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return existsSync(join(state, "opencode", "openai-cogikyo-first"));
}

export function preferred(list: Awaited<ReturnType<typeof survey>>) {
  return list.find(({ open, id }) => open && id === usageProviders.openai.id) ?? list.find(({ open }) => open);
}
