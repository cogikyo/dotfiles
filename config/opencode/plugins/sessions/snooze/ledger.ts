import type { Database } from "bun:sqlite";
import type { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { RootID } from "../../focus/rpc.ts";
import { opened } from "../../mail/store.ts";
import type { Ship } from "../../workflow/ship.ts";
import { graph, serial } from "../writes.ts";
import { Control, ID, Outcome, Wake, Why } from "./terms.ts";

const Member = Schema.Struct({
  id: RootID,
  rev: ID,
  binding: ID,
  joined: Schema.optionalKey(Schema.Int),
  owed: Schema.optionalKey(Schema.NonEmptyString),
});
export type Member = typeof Member.Type;
const Group = Schema.Struct({
  id: ID,
  owner: RootID,
  members: Schema.Array(Member).check(Schema.isMinLength(1)),
  why: Why,
  wake: Wake,
  phase: Schema.Literals(["proposed", "active"]),
  since: Schema.Int,
  peer: Schema.optionalKey(ID),
  anchor: Schema.optionalKey(ID),
  requester: Schema.optionalKey(RootID),
  request: Schema.optionalKey(Schema.NonEmptyString),
  permit: Schema.optionalKey(Schema.Struct({ id: Schema.NonEmptyString, at: Schema.Int })),
  repair: Schema.optionalKey(Schema.Literal("peer")),
});
export type Group = typeof Group.Type;
const Return = Schema.Struct({
  id: ID,
  group: ID,
  since: Schema.Int,
  at: Schema.Int,
  owner: RootID,
  members: Schema.Array(
    Schema.Struct({
      ...Member.fields,
      approval: Schema.optionalKey(Schema.String),
      chosen: Schema.optionalKey(Schema.String),
      queued: Schema.optionalKey(Schema.Array(Schema.String)),
      superseded: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  reason: Schema.Literals(["release", "replacement", "time", "desk", "result"]),
  proof: Schema.optionalKey(Schema.Struct({ from: RootID, to: RootID, id: Schema.NonEmptyString })),
  wake: Schema.optionalKey(
    Schema.Struct({
      individual: Schema.Boolean,
      to: Schema.optionalKey(RootID),
      attempted: Schema.optionalKey(Schema.Int),
    }),
  ),
});
export type Return = typeof Return.Type;
export const message = (end: Return) => `msg_snooze_${end.id}`;
export const delivered = (db: Database, end: Return) =>
  !!end.wake?.to &&
  !!db
    .query(`
  SELECT 1 FROM session_message WHERE session_id=?1 AND id=?2 AND type='synthetic'
    AND data ->> '$.metadata.source'='snooze' AND data ->> '$.metadata.release'=?3
  UNION ALL SELECT 1 FROM session_inbox WHERE session_id=?1 AND id=?2 AND type='synthetic'
    AND payload ->> '$.metadata.source'='snooze' AND payload ->> '$.metadata.release'=?3
  LIMIT 1`)
    .get(end.wake.to, message(end), end.id);
const Receipt = Schema.Struct({ id: Schema.String, digest: ID, outcome: Outcome });
const Ledger = Schema.Struct({
  version: Schema.Literal(1),
  groups: Schema.Array(Group),
  returns: Schema.Array(Return),
  receipts: Schema.Array(Receipt),
  checkpoint: Schema.Int,
  wake: Schema.Int,
});
export type Ledger = typeof Ledger.Type;
const decode = Schema.decodeUnknownSync(Ledger, { onExcessProperty: "error" });
const decodeMode = Schema.decodeUnknownSync(Control, { onExcessProperty: "error" });
export const key = "snooze";
export const namespace = (name: string) => `plugin:${Buffer.from(name, "utf16le").swap16().toString("hex")}:`;
export const stored = namespace("sessions") + key;
export const hash = (input: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(input)).digest("base64url");
export const fresh = () => crypto.randomUUID();

export function mode(): Control {
  const folder = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  try {
    return decodeMode(JSON.parse(readFileSync(path.join(folder, "opencode/snooze-control.json"), "utf8")));
  } catch {
    throw new Error("Project Snooze controls unavailable.");
  }
}

export function read(db: Database): Ledger {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?").get(stored);
  if (!row) return { version: 1, groups: [], returns: [], receipts: [], checkpoint: 0, wake: 0 };
  const ledger = decode(JSON.parse(row.value));
  const seen = new Set<string>();
  for (const group of ledger.groups) {
    for (const { id } of group.members) {
      if (seen.has(id)) throw new Error("Overlapping project holds.");
      seen.add(id);
    }
  }
  return ledger;
}

export const load = (file: string) => opened(file, read);
export const contains = (group: Pick<Group, "members">, id: string) => group.members.some((member) => member.id === id);
export const active = (ledger: Ledger, id: string) =>
  ledger.groups.find((group) => group.phase === "active" && contains(group, id));
export const latest = (ledger: Ledger, id: string) => ledger.returns.findLast((end) => contains(end, id));
const changing = Symbol.for("opencode.snooze.changing");
const host = globalThis as typeof globalThis & { [changing]?: Set<string> };
const pending = (host[changing] ??= new Set());

export function status(file: string, id: string, approval?: string, pick?: Ship["pick"]) {
  try {
    const ledger = load(file);
    const end = latest(ledger, id);
    const held = pending.has(id) || !!active(ledger, id);
    const expired =
      !!approval &&
      ledger.returns.some(({ members, at }) => {
        const member = members.find((row) => row.id === id);
        if (!member) return false;
        if (member.approval === approval || member.chosen === approval) return true;
        return pick && (pick.at <= at || (pick.message && member.queued?.includes(pick.message)));
      });
    return { held, expired, generation: end?.id };
  } catch {
    throw new Error("Cannot read Project Snooze. Do not start new work until the hold can be checked.");
  }
}

export function dispatch(file: string, id: string) {
  const { held, generation } = status(file, id);
  if (held) throw new Error("Project snoozing. Coordinate or steer running work only. Wait for release.");
  return generation;
}

export type Commit = (next: Ledger, changing?: readonly string[]) => Promise<void>;
export function writer(ctx: Plugin.Context, file: string, changed: () => void) {
  return <T>(run: (ledger: Ledger, save: Commit) => Promise<T>) =>
    serial(graph, async () => {
      let before = load(file);
      return run(before, async (next, ids = []) => {
        if (!isDeepStrictEqual(before, load(file))) throw new Error("Project Snooze changed during this operation.");
        const checked = decode(next);
        ids.forEach((id) => pending.add(id));
        try {
          await ctx.storage.set(key, structuredClone(checked));
          if (!isDeepStrictEqual(load(file), checked)) throw new Error("Project Snooze save unconfirmed.");
          const refresh =
            !isDeepStrictEqual(before.groups, checked.groups) || !isDeepStrictEqual(before.returns, checked.returns);
          before = checked;
          if (refresh) changed();
        } finally {
          ids.forEach((id) => pending.delete(id));
        }
      });
    });
}
export type Write = ReturnType<typeof writer>;
