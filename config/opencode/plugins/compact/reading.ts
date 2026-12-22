import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { TokenUsage } from "@opencode/schema/token-usage";
import { Schema } from "effect";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { opened } from "../mail/store.ts";
import { ladder, threshold, type Ref } from "./limits.ts";
import { label } from "./nudge.ts";

type Host = {
  readonly ctx: Plugin.Context;
  readonly file: string;
  readonly guard: <T>(what: string, work: Promise<T>) => Promise<T | undefined>;
};
type Message = SessionContext["messages"][number];
export type Readings = Map<string, string>;
type Session = { readonly sessionID: string; readonly root: boolean; readonly model: Ref };

const Step = Schema.Struct({
  id: Schema.String,
  tokens: Schema.fromJsonString(TokenUsage.Info),
  model: Schema.fromJsonString(Schema.Struct({ providerID: Schema.String, id: Schema.String })),
});
const isMeasured = Schema.is(Schema.toEncoded(Step));
const decodeStep = Schema.decodeUnknownSync(Step);

const Config = Schema.Struct({
  compaction: Schema.optionalKey(
    Schema.Struct({
      auto: Schema.optionalKey(Schema.Boolean),
      buffer: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
    }),
  ),
});
const decodeConfig = Schema.decodeUnknownSync(Schema.fromJsonString(Config));
const config = path.resolve(import.meta.dirname, "..", "..", "opencode.json");

const stored = `SELECT id, json_extract(data, '$.tokens') AS tokens, json_extract(data, '$.model') AS model
  FROM session_message WHERE id IN (?1, ?2)`;

export const readings = (sessionID: string) => `reading/${sessionID}/`;
export const reader = (sessionID = "") => `reader/${sessionID}`;

const ran = `SELECT id FROM session_v2 WHERE id IN (SELECT value FROM json_each(?1))
  AND max(coalesce(time_busy, 0), coalesce(time_idle, 0)) > ?2`;

export function recent(file: string, sessions: readonly string[], since: number) {
  const rows = opened(file, (db) =>
    db.query<{ id: string }, [string, number]>(ran).all(JSON.stringify(sessions), since),
  );
  return new Set(rows.map(({ id }) => id));
}

async function limit({ model }: Plugin.Context, { root, model: ref }: Session) {
  if (root) return `, target ${label(ladder(ref).target)}`;
  const { compaction } = decodeConfig(await readFile(config, "utf8"));
  if (compaction?.auto === false) return "";
  const { data } = await model.list({ types: ["chat"] });
  const info = data.find((entry) => entry.providerID === ref.providerID && entry.id === ref.id);
  const point = info && threshold(info.limit, compaction?.buffer);
  return point ? `, compacts automatically at ${label(point)}` : "";
}

function change(tokens: number, model: Ref, last?: typeof Step.Type) {
  if (!last) return "";
  const before = TokenUsage.total(last.tokens);
  if (last.model.id !== model.id) return ` (was ${label(before)} on ${last.model.id})`;
  return ` (${before - tokens >= 500 ? "-" : "+"}${label(Math.abs(tokens - before))})`;
}

function intro(root: boolean) {
  const target = root ? " At the target, a note suggests compacting." : "";
  return `OpenCode adds this automatic reading after each step, with the change since the last one in parentheses. Tool results and messages newer than that reply are not counted yet.${target} It needs no reply or mention.`;
}

async function take({ ctx, file }: Host, session: Session, id: string, previous?: string) {
  const rows = opened(file, (db) => db.query<unknown, [string, string]>(stored).all(id, previous ?? ""));
  const steps = rows.filter(isMeasured).map((row) => decodeStep(row));
  const step = steps.find((entry) => entry.id === id);
  if (!step || step.tokens.input + step.tokens.cache.read + step.tokens.cache.write === 0) return;
  const tokens = TokenUsage.total(step.tokens);
  const last = steps.find((entry) => entry.id === previous);
  const on = step.model.id === session.model.id ? "" : ` on ${step.model.id}`;
  const line = `Context ${label(tokens)}${change(tokens, step.model, last)}${on} as of your last reply${await limit(ctx, session)}.`;
  const text = previous ? line : `${line} ${intro(session.root)}`;
  if (!previous) await ctx.storage.set(reader(session.sessionID), true);
  await ctx.storage.set(readings(session.sessionID) + id, text);
  return text;
}

export async function read(
  host: Host,
  { messages, saved, ...session }: Session & { readonly messages: readonly Message[]; readonly saved: Readings },
) {
  const steps = messages.flatMap(({ id, role }) => (role === "assistant" && id !== undefined ? [id] : []));
  const known = steps.filter((id) => saved.has(id));
  if (!known.length && saved.size) {
    const keys = [...saved.keys()].map((id) => readings(session.sessionID) + id);
    saved.clear();
    await host.guard("clear old context readings", Promise.all(keys.map((key) => host.ctx.storage.remove(key))));
  }

  const latest = steps.at(-1);
  if (latest && !saved.has(latest) && messages.at(-1)?.role !== "assistant") {
    const text = await host.guard("context reading", take(host, session, latest, known.at(-1)));
    if (text) saved.set(latest, text);
  }

  const placed: Message[] = [];
  let due: string | undefined;
  for (const message of messages) {
    if (due && message.role !== "tool") {
      placed.push({ role: "system", content: [{ type: "text", text: due }] });
      due = undefined;
    }
    placed.push(message);
    if (message.role === "assistant" && message.id !== undefined) due = saved.get(message.id);
  }
  if (due) placed.push({ role: "system", content: [{ type: "text", text: due }] });
  return placed;
}
