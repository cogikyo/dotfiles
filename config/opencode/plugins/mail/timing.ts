import type { Database } from "bun:sqlite";
import { expiry } from "../anthropic/held.ts";
import { parked, type Park } from "../sessions/park.ts";
import { active, claude, standsBy } from "../sessions/roles.ts";
import type { Mail } from "./mail.ts";
import { phase, workWait } from "./verdicts.ts";

const minute = 60_000;
const lead = 5 * minute;
// A cold Claude session rewrites its whole prompt to wake, so standard mail that isn't needed now waits 12 hours for a turn it can join.
const patience = { claude: 12 * 60 * minute, other: 10 * minute };

export type Rest = { park?: Park; phase?: number; held: boolean; expires: number; patience: number };

type Row = { title: string | null; metadata: string | null; provider: string | null };

export function rest(db: Database, id: string): Rest {
  const row = db
    .query<Row, [string]>("SELECT title, metadata, model ->> '$.providerID' AS provider FROM session_v2 WHERE id=?")
    .get(id);
  const metadata = JSON.parse(row?.metadata ?? "{}");
  if (!row || metadata.park !== undefined)
    return {
      park: parked(metadata),
      phase: row ? phase(db, id, metadata) : undefined,
      held: !workWait(id, metadata),
      expires: 0,
      patience: Infinity,
    };
  const cached = !!row.provider && claude.has(row.provider);
  const standing = standsBy(active({ id, title: row.title ?? undefined, metadata, time: {} }));
  return {
    phase: phase(db, id, metadata),
    held: false,
    expires: (cached && expiry(db, id)) || 0,
    patience: standing ? patience[cached ? "claude" : "other"] : Infinity,
  };
}

export function starts({ level, sent }: Mail, { expires, patience }: Rest, now = Date.now()) {
  if (level === "urgent" || level === "important") return true;
  return level === "standard" && ((expires > now && expires - lead <= now) || now - sent >= patience);
}
