import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { id as runID } from "../question/rpc.ts";

// Read on each use, because tests set their own state folder after this loads.
export const state = () => process.env.XDG_STATE_HOME || path.join(homedir(), ".local/state");
export const root = () => path.join(state(), "run");

export const Phase = Schema.Literals(["offered", "starting", "live", "ended", "lost"]);
type Phase = typeof Phase.Type;

const Saved = Schema.fromJsonString(
  Schema.Struct({ phase: Phase, queued: Schema.optionalKey(Schema.Boolean), told: Schema.optionalKey(Schema.Boolean) }),
);
const Spec = Schema.fromJsonString(
  Schema.Struct({
    session_id: Schema.String,
    reason: Schema.String,
    commands: Schema.Array(Schema.String),
    secret: Schema.optionalKey(Schema.String),
  }),
);

const read = (id: string, name: string) => readFileSync(path.join(root(), id, name), "utf8");

export const kept = (id: string) => existsSync(path.join(root(), id, "state.json"));

/** Folders of runs, each with when it was made. A folder can vanish while this reads. */
export function runs() {
  const dir = root();
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((id) => {
    const at = runID.test(id) && statSync(path.join(dir, id), { throwIfNoEntry: false })?.birthtimeMs;
    return at ? [{ id, at }] : [];
  });
}

export function saved(id: string) {
  try {
    return Schema.decodeUnknownSync(Saved)(read(id, "state.json"));
  } catch (error) {
    if (!kept(id)) return undefined;
    throw error;
  }
}

export const spec = (id: string) => Schema.decodeUnknownSync(Spec)(read(id, "spec.json"));

const busy = ({ phase, told }: { phase: Phase; told?: boolean }) => phase !== "offered" && !told;

/** Runs from the moment they start until their session has the result. */
export function running(allowed?: ReadonlySet<string>) {
  return runs().flatMap(({ id }) => {
    if (allowed && !allowed.has(id)) return [];
    const found = saved(id);
    if (!found || !busy(found)) return [];
    return [{ id, sessionID: spec(id).session_id }];
  });
}
