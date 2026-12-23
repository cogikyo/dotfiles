import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Changes } from "./changes.ts";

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
      if (seen.has(t.turnNumber) || !(Date.parse(t.endedAt) > 0)) return;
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

export function syncGrok(table: Database, { put, revert }: Changes) {
  let files: string[];
  try {
    const usage = new Bun.Glob(".grok/sessions/*/*/usage.json");
    files = Array.from(usage.scanSync({ cwd: process.env.HOME || homedir(), absolute: true }));
  } catch {
    return;
  }
  const known = table.query<{ stamp: string }, [string]>("SELECT stamp FROM grok_files WHERE session = ?1");
  const save = table.query("INSERT OR REPLACE INTO grok_files (session, stamp) VALUES (?1, ?2)");
  const held = table.query<{ id: string }, [string]>("SELECT id FROM steps WHERE source = 'grok' AND session = ?1");
  for (const file of files) {
    const session = path.basename(path.dirname(file));
    const usage = changed(file, known.get(session)?.stamp);
    if (!usage) continue;
    const lost = new Set(held.all(session).map(({ id }) => id));
    for (const t of usage.turns) {
      const id = `grok:${session}:${t.turnNumber}`;
      const ended = Date.parse(t.endedAt);
      lost.delete(id);
      put({
        source: "grok",
        session,
        id,
        position: t.turnNumber,
        created: ended,
        updated: ended,
        completed: ended,
        streamed: null,
        tool: null,
        inline_tool: null,
        provider: "xai",
        model: "grok-4.7",
        input_tokens: t.inputTokens - t.cachedReadTokens - t.cacheCreationTokens,
        output_tokens: t.outputTokens - t.reasoningTokens,
        reasoning_tokens: t.reasoningTokens,
        cache_read_tokens: t.cachedReadTokens,
        cache_write_tokens: t.cacheCreationTokens,
        cost_usd: (t.costUsdTicks ?? 0) / 1e10,
        coverage: "reported",
        recovered_output: 0,
        recovered_reasoning: 0,
        recovered_cache_read: 0,
      });
    }
    for (const id of lost) revert(id);
    save.run(session, usage.stamp);
  }
}
