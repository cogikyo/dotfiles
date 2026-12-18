import { Model } from "@opencode/schema/model";
import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { gunzipSync } from "node:zlib";
import type { Tokens } from "./rpc.ts";

type Rate = typeof Model.Cost.Encoded;
type Catalog = Map<string, readonly Rate[]>;

const long = { type: "context", size: 272_000 } as const;
const astra = [
  { input: 8, output: 40, cache: { read: 0.4, write: 10 } },
  { tier: long, input: 16, output: 60, cache: { read: 0.8, write: 20 } },
];
const fallback: Catalog = new Map([
  ["openai/gpt-6.3-astra", astra],
  ["openai/gpt-6.2-astra", astra],
  [
    "openai/gpt-6.2-sol",
    [
      { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } },
      { tier: long, input: 4, output: 15, cache: { read: 0.2, write: 5 } },
    ],
  ],
  ["google/gemini-4-hydrogen", [{ input: 1.5, output: 7.5, cache: { read: 0.075, write: 0 } }]],
  ["google/gemini-helium", [{ input: 1.5, output: 7.5, cache: { read: 0.075, write: 0 } }]],
  ["google/gemini-4-neon", [{ input: 3, output: 15, cache: { read: 0.15, write: 0 } }]],
  ["google/gemini-4-carbon", [{ input: 4, output: 20, cache: { read: 0.2, write: 0 } }]],
]);

const catalog = `
  SELECT value FROM kv WHERE key GLOB 'models-dev:*:catalog'
  ORDER BY key = 'models-dev:v7:catalog' DESC, key DESC LIMIT 1`;

type Entry = { id: string; cost: unknown };
type Snapshot = { info: { id: string }; models: Entry[]; speeds?: Entry[] };
type Range = { lt?: string; lte?: string; gt?: string; gte?: string };
type Override = { providerID: string; modelID: string; cases: { date?: Range; cost: unknown }[] };
const costs = Schema.is(Schema.Array(Model.Cost));

function matches(today: string, date?: Range) {
  return (
    !date ||
    ((!date.lt || today < date.lt) &&
      (!date.lte || today <= date.lte) &&
      (!date.gt || today > date.gt) &&
      (!date.gte || today >= date.gte))
  );
}

function unpack(base: string): Catalog {
  const prices: Catalog = new Map();
  const snapshots: Snapshot[] = JSON.parse(gunzipSync(Buffer.from(base, "base64")).toString());
  for (const snapshot of snapshots) {
    if (typeof snapshot?.info?.id !== "string" || !Array.isArray(snapshot.models)) continue;
    for (const model of snapshot.models.concat(snapshot.speeds ?? []))
      if (typeof model?.id === "string" && costs(model.cost)) prices.set(`${snapshot.info.id}/${model.id}`, model.cost);
  }
  return prices;
}

function cached(db: Database, today: string): Catalog {
  try {
    const row = db.query<{ value: string }, []>(catalog).get();
    if (!row) return new Map();
    const { base, dateCosts = [] }: { base: string; dateCosts?: Override[] } = JSON.parse(row.value);
    const prices = unpack(base);
    for (const override of dateCosts) {
      const key = `${override.providerID}/${override.modelID}`;
      const match = override.cases.find(({ date }) => matches(today, date));
      if (prices.has(key) && costs(match?.cost)) prices.set(key, match.cost);
    }
    return prices;
  } catch {
    return new Map();
  }
}

function canonical(provider: string, id: string) {
  if (["agy", "gemini", "google-ai-plan"].includes(provider) || id.startsWith("gemini-")) return "google";
  if (provider.startsWith("anthropic-") || id.startsWith("claude-")) return "anthropic";
  if (id.startsWith("gpt-")) return "openai";
  if (id.startsWith("grok-")) return "xai";
  return provider;
}

function select(rates: readonly Rate[] | undefined, context: number) {
  let best: Rate | undefined;
  for (const rate of rates ?? []) {
    if (!rate.tier) best ??= rate;
    else if (context > rate.tier.size && (!best?.tier || rate.tier.size > best.tier.size)) best = rate;
  }
  if (!best || !(best.input || best.output || best.cache.read || best.cache.write)) return undefined;
  return best;
}

export function pricing(db: Database, today: string) {
  const prices = cached(db, today);
  return (provider: string, model: unknown, tokens: Tokens) => {
    const id = typeof model === "string" ? model : "";
    const key = `${canonical(provider, id)}/${id}`;
    const context = tokens.input_tokens + tokens.cache_read_tokens + tokens.cache_write_tokens;
    const rate =
      select(prices.get(`${provider}/${id}`), context) ??
      select(prices.get(key), context) ??
      select(fallback.get(key), context);
    let unpriced_tokens = 0;
    function price(amount: number, unit?: number) {
      if (unit && unit > 0) return amount * unit;
      unpriced_tokens += amount;
      return 0;
    }
    const total =
      price(tokens.input_tokens, rate?.input) +
      price(tokens.output_tokens + tokens.reasoning_tokens, rate?.output) +
      price(tokens.cache_read_tokens, rate?.cache.read) +
      price(tokens.cache_write_tokens, rate?.cache.write);
    return { estimate_usd: total / 1_000_000, unpriced_tokens };
  };
}
