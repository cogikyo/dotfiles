import type { Database } from "bun:sqlite";
import { Option, Schema } from "effect";
import { opened } from "../mail/store.ts";
import { Park } from "./park.ts";
import { conceal, type Link } from "./query.ts";
import { tag } from "./tags.ts";

type Session = Link & { active: number; park: string | null };
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Park));
const links = `
  SELECT id, parent_id AS parent, fork_session_id AS fork, title,
    parent_id IS NULL AND time_archived IS NULL AND
      iif(json_valid(metadata), json_type(metadata, '$.closed') IS NULL, metadata IS NULL) AS active,
    iif(parent_id IS NULL AND json_valid(metadata), metadata -> '$.park', NULL) AS park
  FROM session_v2`;

export const inventory = (file: string) => opened(file, screen);

export function screen(db: Database) {
  const sessions = db.query<Session, []>(links).all();
  const hidden = conceal(sessions);
  const roots = new Map<string, { title: string | null; on?: string }>();
  for (const { id, active, title, park } of sessions) {
    if (!active || hidden.has(id) || id.startsWith("ses_aut_") || tag(title ?? undefined)?.state) continue;
    const wake = park ? Option.getOrUndefined(decode(park))?.wake : undefined;
    roots.set(id, { title, on: wake?.kind === "blocked" ? wake.on : undefined });
  }
  return { hidden, roots };
}

export function waits(file: string) {
  const { roots } = inventory(file);
  const edges = [];
  for (const [id, { on }] of roots) if (on && roots.has(on)) edges.push({ id, on });
  return edges;
}
