import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Turn = Schema.Struct({
  turnNumber: count,
  endedAt: Schema.String,
  inputTokens: count,
  outputTokens: count,
  cachedReadTokens: count,
  cacheCreationTokens: count,
  reasoningTokens: count,
  totalTokens: count,
  modelCalls: count,
  costUsdTicks: Schema.optionalKey(count),
});
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ turns: Schema.Array(Turn) })));

function changed(file: string, previous?: string) {
  try {
    const stat = lstatSync(file, { bigint: true });
    const stamp = `${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
    if (!stat.isFile() || stamp === previous) return;
    const { turns } = decode(readFileSync(file, "utf8"));
    const seen = new Set<number>();
    for (const t of turns) {
      if (seen.has(t.turnNumber) || !Number.isFinite(Date.parse(t.endedAt))) return;
      seen.add(t.turnNumber);
      if (t.inputTokens + t.outputTokens !== t.totalTokens) return;
      if (t.cachedReadTokens + t.cacheCreationTokens > t.inputTokens || t.reasoningTokens > t.outputTokens) return;
      if (t.costUsdTicks === undefined && (t.modelCalls || t.totalTokens)) return;
    }
    return { stamp, turns };
  } catch {
    return;
  }
}

export function syncGrok(table: Database) {
  let files: string[];
  try {
    const usage = new Bun.Glob(".grok/sessions/*/*/usage.json");
    files = Array.from(usage.scanSync({ cwd: process.env.HOME || homedir(), absolute: true }));
  } catch {
    return;
  }
  const known = table.query<{ stamp: string }, [string]>("SELECT stamp FROM grok_files WHERE session = ?1");
  const save = table.query("INSERT OR REPLACE INTO grok_files (session, stamp) VALUES (?1, ?2)");
  const remove = table.query("DELETE FROM steps WHERE source = 'grok' AND session = ?1");
  const insert = table.query(`
    INSERT INTO steps (source, session, id, position, created, updated, completed, provider, model,
      input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
      coverage, recovered_output, recovered_reasoning, recovered_cache_read)
    VALUES ('grok', $session, $id, $turn, $ended, $ended, $ended, 'xai', 'grok-4.7',
      $input, $output, $reasoning, $read, $write, $cost, 'reported', 0, 0, 0)`);
  for (const file of files) {
    const session = path.basename(path.dirname(file));
    const usage = changed(file, known.get(session)?.stamp);
    if (!usage) continue;
    remove.run(session);
    for (const t of usage.turns) {
      insert.run({
        session,
        id: `grok:${session}:${t.turnNumber}`,
        turn: t.turnNumber,
        ended: Date.parse(t.endedAt),
        input: t.inputTokens - t.cachedReadTokens - t.cacheCreationTokens,
        output: t.outputTokens - t.reasoningTokens,
        reasoning: t.reasoningTokens,
        read: t.cachedReadTokens,
        write: t.cacheCreationTokens,
        cost: (t.costUsdTicks ?? 0) / 1e10,
      });
    }
    save.run(session, usage.stamp);
  }
}
