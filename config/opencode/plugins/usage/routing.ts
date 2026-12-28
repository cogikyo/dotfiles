import fs from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import type { models } from "../sessions/model.ts";
import { writes } from "../sessions/writes.ts";
import { cacheDir, withExclusiveLock, writeJSON } from "./cache.ts";
import { type Definition, type Note, type Routing, SavedRouting, UpdateRouting } from "./rpc.ts";
import { WEEK_MS } from "./types.ts";

const file = () => path.join(cacheDir(), "routing.json");
const serialize = writes("opencode.usage.routing.queues");
const utf8 = new TextDecoder("utf-8", { fatal: true });
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(SavedRouting), { onExcessProperty: "error" });
const command = Schema.decodeUnknownOption(UpdateRouting, { onExcessProperty: "error" });
export type ListPicks = () => ReturnType<typeof models>;
type Result = keyof typeof Definition.methods.setRouting.errors | { revision: string };

async function read(): Promise<Routing | undefined> {
  try {
    return Option.getOrUndefined(decode(utf8.decode(await fs.readFile(file()))));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { revision: "initial" };
    return undefined;
  }
}

function effective(saved: Routing, now: number): Routing {
  if (saved.note && Date.parse(saved.note.until) <= now) return { revision: `expired-${saved.revision}` };
  return saved;
}

export async function readRouting(now?: number): Promise<Routing | undefined> {
  const saved = await read();
  return saved && effective(saved, now ?? Date.now());
}

async function eligible(note: Note, list: ListPicks) {
  if (!("pick" in note)) return true;
  const { provider_id, model_id, variant } = note.pick;
  return (await list()).some(
    ({ providerID, modelID, variants }) =>
      providerID === provider_id && modelID === model_id && variants.includes(variant),
  );
}

export async function setRouting(input: unknown, list: ListPicks, now: () => number) {
  const parsed = command(input);
  if (Option.isNone(parsed)) return "invalid_routing";
  const { revision, routing } = parsed.value;
  return serialize(file(), () =>
    withExclusiveLock<Result>("routing", async () => {
      const saved = await read();
      if (!saved) return "invalid_routing";
      const start = now();
      if (effective(saved, start).revision !== routing.expected_revision) return "stale_revision";
      if (revision === saved.revision) return "invalid_routing";
      const note = "note" in routing ? routing.note : undefined;
      if (!note && !saved.note) return "invalid_routing";
      if (note) {
        const until = Date.parse(note.until);
        if (until <= start) return "expired";
        if (until > start + WEEK_MS || !(await eligible(note, list))) return "invalid_routing";
        const at = now();
        if (effective(saved, at).revision !== routing.expected_revision) return "stale_revision";
        if (until <= at) return "expired";
      }
      await writeJSON(file(), { revision, note });
      return { revision };
    }),
  );
}
