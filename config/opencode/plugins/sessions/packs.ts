import type { Database } from "bun:sqlite";
import { columns } from "./changes.ts";
import type { Row } from "./steps.ts";

const hour = 3_600_000;
const kept = 31 * 24;
const format = 1;
const words = ["source", "session", "provider", "model", "coverage"] as const;
type Word = (typeof words)[number];
type Numeric = Exclude<(typeof columns)[number], Word>;
type Dicts<T extends readonly (keyof Row)[]> = { [K in keyof T]: Row[T[K]][] };
const numbers = columns.filter((name): name is Numeric => !(words as readonly string[]).includes(name));
const layout = [...words, ...numbers] as const;
const slot = new Map<keyof Row, number>(layout.map((name, i) => [name, i]));
const watched = ["position", "removed", ...columns];
const list = (row: string) => `(${watched.map((name) => `${row}.${name}`).join()})`;

// Never drop `packs` and leave its triggers, because every write to `steps` then fails.
// Drop the three triggers and the table in one transaction.
const objects = [
  ["table", "packs", "CREATE TABLE packs (hour INTEGER PRIMARY KEY, data BLOB NOT NULL)"],
  [
    "trigger",
    "packs_insert",
    `CREATE TRIGGER packs_insert BEFORE INSERT ON steps BEGIN DELETE FROM packs WHERE hour IN (NEW.created / ${hour}, (SELECT created / ${hour} FROM steps WHERE id = NEW.id)); END`,
  ],
  [
    "trigger",
    "packs_update",
    `CREATE TRIGGER packs_update AFTER UPDATE ON steps WHEN ${list("OLD")} IS NOT ${list("NEW")} BEGIN /* format ${format} */ DELETE FROM packs WHERE hour IN (OLD.created / ${hour}, NEW.created / ${hour}); END`,
  ],
  [
    "trigger",
    "packs_delete",
    `CREATE TRIGGER packs_delete AFTER DELETE ON steps BEGIN DELETE FROM packs WHERE hour = OLD.created / ${hour}; END`,
  ],
] as const;

const names = objects.map(([, name]) => `'${name}'`).join();

export function watch(table: Database) {
  const rows = table
    .query<{ type: string; name: string; sql: string | null }, []>(
      `SELECT type, name, sql FROM sqlite_schema WHERE type IN ('table', 'trigger') AND name IN (${names})`,
    )
    .all();
  const held = new Map(rows.map((row) => [`${row.type}:${row.name}`, row.sql]));
  if (rows.length === objects.length && objects.every(([type, name, sql]) => held.get(`${type}:${name}`) === sql))
    return;
  table.run(`
    DROP TRIGGER IF EXISTS packs_insert;
    DROP TRIGGER IF EXISTS packs_update;
    DROP TRIGGER IF EXISTS packs_delete;
    DROP TABLE IF EXISTS packs;`);
  for (const [, , sql] of objects) table.run(sql);
}

function pack(rows: Row[]) {
  const found = words.map(() => new Map<string | null, number>());
  const data = new Float64Array(rows.length * layout.length);
  let at = 0;
  words.forEach((name, i) => {
    const seen = found[i];
    for (const row of rows) {
      const value: string | null = row[name];
      data[at++] = seen.getOrInsertComputed(value, () => seen.size);
    }
  });
  for (const name of numbers) {
    for (const row of rows) {
      const value: number | null = row[name];
      data[at++] = value ?? NaN;
    }
  }
  const head = JSON.stringify(found.map((seen) => Array.from(seen.keys())));
  const size = Math.ceil((Buffer.byteLength(head) + 1) / 8) * 8;
  const text = Buffer.alloc(size, " ");
  text.write(head);
  text[size - 1] = 10;
  return Bun.zstdCompressSync(Buffer.concat([text, new Uint8Array(data.buffer)]));
}

const nil = (value: number) => (Number.isNaN(value) ? null : value);

function* unpack(blob: Uint8Array): Generator<Row> {
  const raw = Bun.zstdDecompressSync(blob);
  const end = raw.indexOf(10) + 1;
  const offset = raw.byteOffset + end;
  const bytes = raw.byteLength - end;
  if (!bytes) return;
  const found: Dicts<typeof words> = JSON.parse(Buffer.from(raw.buffer, raw.byteOffset, end).toString("utf8"));
  const data =
    offset % 8 === 0
      ? new Float64Array(raw.buffer, offset, bytes / 8)
      : new Float64Array(raw.buffer.slice(offset, offset + bytes));
  const n = data.length / layout.length;
  const col = (name: keyof Row) => {
    const begin = slot.get(name)! * n;
    return data.subarray(begin, begin + n);
  };
  const [source, session, provider, model, coverage] = found;
  const c = {
    source: col("source"),
    session: col("session"),
    updated: col("updated"),
    created: col("created"),
    completed: col("completed"),
    streamed: col("streamed"),
    tool: col("tool"),
    inline_tool: col("inline_tool"),
    provider: col("provider"),
    model: col("model"),
    input_tokens: col("input_tokens"),
    output_tokens: col("output_tokens"),
    reasoning_tokens: col("reasoning_tokens"),
    cache_read_tokens: col("cache_read_tokens"),
    cache_write_tokens: col("cache_write_tokens"),
    cost_usd: col("cost_usd"),
    coverage: col("coverage"),
    recovered_output: col("recovered_output"),
    recovered_reasoning: col("recovered_reasoning"),
    recovered_cache_read: col("recovered_cache_read"),
  };
  for (let i = 0; i < n; i++)
    yield {
      source: source[c.source[i]],
      session: session[c.session[i]],
      updated: c.updated[i],
      created: c.created[i],
      completed: nil(c.completed[i]),
      streamed: nil(c.streamed[i]),
      tool: nil(c.tool[i]),
      inline_tool: nil(c.inline_tool[i]),
      provider: provider[c.provider[i]],
      model: model[c.model[i]],
      input_tokens: c.input_tokens[i],
      output_tokens: c.output_tokens[i],
      reasoning_tokens: c.reasoning_tokens[i],
      cache_read_tokens: c.cache_read_tokens[i],
      cache_write_tokens: c.cache_write_tokens[i],
      cost_usd: c.cost_usd[i],
      coverage: coverage[c.coverage[i]],
      recovered_output: c.recovered_output[i],
      recovered_reasoning: c.recovered_reasoning[i],
      recovered_cache_read: c.recovered_cache_read[i],
    };
}

export type Range = { from: number; to: number; now: number; deadline: number };

export function load(table: Database, { from, to, now, deadline }: Range) {
  const read = table.query<Row, [number, number]>(
    `SELECT ${columns.join()} FROM steps WHERE created >= ?1 AND created < ?2 AND removed IS NULL ORDER BY created, position`,
  );
  const save = table.query("INSERT INTO packs VALUES (?1, ?2)");
  const cutoff = Math.floor(now / hour) - kept;
  const [first, open] = [Math.floor(from / hour), Math.floor(Math.min(now, to) / hour)];
  table.query("DELETE FROM packs WHERE hour < ?1").run(cutoff);
  const held = new Map(
    table
      .query<{ hour: number; data: Uint8Array }, [number, number]>(
        "SELECT hour, data FROM packs WHERE hour >= ?1 AND hour < ?2",
      )
      .all(first, open)
      .map((row) => [row.hour, row.data]),
  );
  const chunks: (Uint8Array | Row[])[] = [];
  let at = first;
  while (at < open) {
    const packed = held.get(at);
    if (packed) {
      chunks.push(packed);
      at++;
      continue;
    }
    if (at >= cutoff && performance.now() <= deadline) {
      const data = pack(read.all(at * hour, (at + 1) * hour));
      save.run(at, data);
      chunks.push(data);
      at++;
      continue;
    }
    const start = at;
    const stop = at < cutoff ? Math.min(open, cutoff) : open;
    while (at < stop && !held.has(at)) at++;
    chunks.push(read.all(Math.max(from, start * hour), at * hour));
  }
  const live = read.all(Math.max(from, open * hour), to);
  if (live.length) chunks.push(live);
  return (function* () {
    for (const chunk of chunks) {
      if (chunk instanceof Uint8Array) {
        for (const row of unpack(chunk)) if (row.created >= from && row.created < to) yield row;
      } else yield* chunk;
    }
  })();
}
