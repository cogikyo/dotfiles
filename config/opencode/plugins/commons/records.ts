import { Schema } from "effect";
import type { Snapshot } from "./rpc.ts";
import rules from "./rules.json";

const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const Build = Schema.Struct({
  type: Schema.Literal("build"),
  attempt: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  base: Hash,
  page: Schema.Int.check(Schema.isGreaterThan(0)),
  keys: Schema.Record(Schema.String.check(Schema.isMaxLength(96)), Hash),
  final: Schema.Boolean,
});
type Request = Pick<typeof Build.Type, "attempt" | "base"> & { keys: Map<string, string> };
type Full = Omit<Snapshot, "rev">;
type Row = { key: string; topic?: string; hash: string; body: unknown };

function difference({ topics, people, pulse, days, last24h }: Full, keys: Map<string, string>) {
  const hashes = new Map<string, string>();
  const rows: Row[] = [];
  function add(key: string, body: unknown, topic?: string) {
    const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(body)).digest("hex");
    hashes.set(key, hash);
    if (hash !== keys.get(key)) rows.push({ key, topic, hash, body });
  }
  for (const { posts, ...topic } of topics) {
    add(`topic:${topic.name}`, topic, topic.name);
    for (const { seen, ...post } of posts) {
      add(`post:${post.seq}`, post, topic.name);
      if (seen.length) add(`seen:${post.seq}`, seen, topic.name);
    }
  }
  if (!pulse) throw new Error("Missing activity");
  for (const entry of pulse.rows) add(`pulse:${entry.id}`, entry, entry.topic);
  for (const [id, person] of Object.entries(people)) add(`person:${id}`, person);
  add("totals", {
    topics: topics.map(({ name }) => name),
    days,
    last24h,
    pulse: { since: pulse.since, through: pulse.through },
  });
  const digest = new Bun.CryptoHasher("sha256");
  for (const key of [...hashes.keys()].toSorted()) digest.update(`${key} ${hashes.get(key)}\n`);
  const removed = [...keys.keys()].filter((key) => !hashes.has(key));
  return { rows, removed, digest: digest.digest("hex") };
}

export function batches(full: Full, { attempt, base, keys }: Request) {
  const { rows, removed, digest } = difference(full, keys);
  const header = { type: "batch", attempt, base, at: full.at, rules: rules.version, digest };
  const pages: string[] = [];
  let page = { ...header, page: 1, rows: [] as Row[], removed: [] as string[], final: false };
  const capacity = () => 256 * 1024 - 1 - Buffer.byteLength(JSON.stringify(page));
  let left = capacity();
  function reserve(item: Row | string) {
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > left) {
      pages.push(JSON.stringify(page));
      page = { ...header, page: page.page + 1, rows: [], removed: [], final: false };
      left = capacity();
      if (bytes > left) throw new Error("Commons row exceeds a page");
    }
    left -= bytes;
  }
  for (const row of rows) {
    reserve(row);
    page.rows.push(row);
  }
  for (const key of removed) {
    reserve(key);
    page.removed.push(key);
  }
  pages.push(JSON.stringify({ ...page, final: true }));
  return pages;
}
