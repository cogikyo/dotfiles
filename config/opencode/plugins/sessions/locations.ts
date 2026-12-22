import type { Plugin } from "@opencode/plugin";

const patience = 8_000;

export type Location = { directory: string; workspaceID?: string | null };
type Place = { ctx?: Plugin.Context; agent?: string };

const key = Symbol.for("opencode.sessions.locations");
type State = { places: Map<string, Place>; stalls: Set<string>; loads: Map<string, Promise<void>> };
const host = globalThis as typeof globalThis & { [key]?: State };
const { places, stalls, loads } = (host[key] ??= { places: new Map(), stalls: new Set(), loads: new Map() });

export const place = ({ directory, workspaceID }: Location) => JSON.stringify([directory, workspaceID ?? null]);

export const known = (location: Location) => places.get(place(location));

export const loaded = (location: Location) => known(location)?.ctx;

export const listening = () => places.values().some(({ ctx }) => ctx);

export const stalled = (location: Location) => stalls.has(place(location));

export function enter(ctx: Plugin.Context, agent: string | undefined) {
  places.set(place(ctx.location), { ctx, agent });
  stalls.delete(place(ctx.location));
}

export function leave(ctx: Plugin.Context) {
  for (const entry of places.values()) if (entry.ctx === ctx) entry.ctx = undefined;
}

async function wait(ctx: Plugin.Context, at: Location) {
  const until = Date.now() + patience;
  const location = { directory: at.directory, workspace: at.workspaceID ?? undefined };
  let refused: unknown;
  void ctx.agent.list({ location }).catch((error: unknown) => (refused = error));
  while (!loaded(at)) {
    if (refused || Date.now() > until) {
      stalls.add(place(at));
      throw new Error(`sessions: ${at.directory} did not finish loading`, { cause: refused });
    }
    await Bun.sleep(20);
  }
}

export async function load(ctx: Plugin.Context, at: Location) {
  if (loaded(at)) return;
  if (stalled(at)) throw new Error(`sessions: ${at.directory} still hasn't finished loading`);
  const name = place(at);
  const waiting = loads.get(name) ?? wait(ctx, at).finally(() => loads.delete(name));
  loads.set(name, waiting);
  return waiting;
}
