import { opened } from "../mail/store.ts";
import { ancestors } from "../sessions/choices.ts";
import { below as descendants, flagged } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";

export type Link = {
  readonly id: string;
  readonly title: string | null;
  readonly origin: string | null;
  readonly hidden?: boolean;
};
export type Links = ReadonlyMap<string, Link>;

const origin = "iif(json_valid(s.metadata), s.metadata ->> '$.origin', NULL)";

const ancestry = `
  WITH RECURSIVE up(id) AS (
    SELECT value FROM json_each(?1)
    UNION
    SELECT ${origin} FROM up JOIN session_v2 s ON s.id = up.id
  )
  SELECT s.id, s.title, ${origin} AS origin FROM up JOIN session_v2 s ON s.id = up.id`;

const roots = `
  SELECT s.id, s.title, ${origin} AS origin,
    s.time_archived IS NULL AND iif(json_valid(s.metadata), json_type(s.metadata, '$.closed') IS NULL, 1) AS open
  FROM session_v2 s WHERE s.parent_id IS NULL`;

const index = <T extends Link>(rows: readonly T[]) => new Map(rows.map((row) => [row.id, row]));

export const above = (file: string, ids: readonly string[]): Map<string, Link> =>
  opened(file, (db) => {
    db.run("BEGIN");
    const rows = db.query<Link, [string]>(ancestry).all(JSON.stringify(ids));
    const links = index(rows);
    const origins = rows.flatMap((row) => (row.origin ? [row.origin] : []));
    if (!origins.length) return links;
    const family = ancestors(db, origins);
    const known = new Set(family.map((row) => row.id));
    const missing = (id: string | null) => id !== null && !known.has(id);
    const hidden = family
      .filter((row) => flagged(row) || missing(row.parent) || missing(row.fork))
      .map((row) => row.id);
    for (const id of descendants(family, hidden)) {
      const row = links.get(id);
      if (row) links.set(id, { ...row, hidden: true, title: null });
    }
    return links;
  });

export function chain(id: string, links: Links) {
  const seen = new Set([id]);
  for (const step of seen) {
    const next = links.get(step)?.origin;
    if (next) seen.add(next);
  }
  return [...seen].slice(1);
}

const all = (file: string) => opened(file, (db) => index(db.query<Link & { open: number }, []>(roots).all()));
const listed = (links: ReadonlyMap<string, Link & { open: number }>) =>
  [...links.values()].filter((row) => row.open && !tag(row.title ?? undefined)?.state).map((row) => row.id);

export const open = (file: string) => listed(all(file));

export function below(file: string, id: string) {
  const links = all(file);
  return listed(links).filter((root) => root !== id && chain(root, links).includes(id));
}
