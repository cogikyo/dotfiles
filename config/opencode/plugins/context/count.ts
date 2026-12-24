import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { SYSTEM_IDENTITY, transformBody } from "../anthropic/claude-auth/transforms.js";
import { sign } from "../anthropic/headers.ts";

export type Tool = { name: string; description?: string; inputSchema?: unknown };
export type Draft = { model: string; system: string; tools: readonly Tool[]; opening: readonly string[] };
export type Counter = { id: string; count: (draft: Draft) => Promise<number> };
export const reasons = ["login", "expired", "offline", "refused", "unavailable"] as const;
export type Reason = (typeof reasons)[number];

export class Uncounted extends Error {
  constructor(
    readonly reason: Reason,
    readonly status?: number,
  ) {
    super(status === undefined ? reason : `${reason} ${status}`);
  }
}

const endpoint = "https://api.anthropic.com/v1/messages/count_tokens?beta=true";
const beta = "token-counting-2024-11-01";
const margin = 60_000;
const patience = 20_000;
const lanes = 6;
const capacity = 2048;

const Login = Schema.Struct({ accessToken: Schema.NonEmptyString, expiresAt: Schema.Number });
const File = Schema.Union([Schema.Struct({ claudeAiOauth: Login }), Login]);
const isFile = Schema.is(File);
const isCount = Schema.is(Schema.Struct({ input_tokens: Schema.Number }));

export function counterFor(providerID: string, signal: AbortSignal): Counter | undefined {
  const account = Object.values(claudeAccounts).find(({ id }) => id === providerID);
  return account && claude(account.configDir, signal);
}

function claude(configDir: string, signal: AbortSignal): Counter {
  return {
    id: "claude",
    async count(draft) {
      signal.throwIfAborted();
      const token = await login(configDir);
      signal.throwIfAborted();
      const headers = signed(token, draft.model);
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: wire(draft),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(patience)]),
      }).catch(() => {
        throw new Uncounted("offline");
      });
      if (!response.ok) throw new Uncounted("refused", response.status);
      const result: unknown = await response.json().catch(() => undefined);
      if (!isCount(result)) throw new Uncounted("refused", response.status);
      return result.input_tokens;
    },
  };
}

function signed(token: string, model: string) {
  try {
    return sign(new Headers({ "content-type": "application/json", "anthropic-beta": beta }), token, model);
  } catch {
    throw new Uncounted("login");
  }
}

async function login(configDir: string) {
  if (process.env.OPENCODE_SESSION_ID) throw new Uncounted("login");
  const file: unknown = await readFile(path.join(configDir, ".credentials.json"), "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => undefined);
  if (!isFile(file)) throw new Uncounted("login");
  const { accessToken, expiresAt } = "claudeAiOauth" in file ? file.claudeAiOauth : file;
  if (expiresAt <= Date.now() + margin) throw new Uncounted("expired");
  return accessToken;
}

const block = (text: string) => ({ type: "text", text });

export function wire({ model, system, tools, opening }: Draft) {
  const shaped = transformBody(
    JSON.stringify({
      model,
      system: [SYSTEM_IDENTITY, system].filter(Boolean).map(block),
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })),
      messages: [{ role: "user", content: (opening.length > 0 ? opening : ["hi"]).map(block) }],
    }),
  );
  if (typeof shaped !== "string") throw new Uncounted("unavailable");
  return shaped;
}

const counts = new Map<string, number>();
const running = new WeakMap<Counter, Map<string, Promise<number>>>();

function counted(counter: Counter, draft: Draft) {
  const key = createHash("sha256")
    .update(`${counter.id}\n${JSON.stringify(draft)}`)
    .digest("hex");
  const known = counts.get(key);
  if (known !== undefined) return known;
  const pending = running.get(counter) ?? new Map<string, Promise<number>>();
  const current = pending.get(key);
  if (current) return current;
  running.set(counter, pending);
  const work = counter
    .count(draft)
    .then((size) => {
      counts.set(key, size);
      if (counts.size > capacity) counts.delete(counts.keys().next().value!);
      return size;
    })
    .finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

export async function all(counter: Counter, drafts: readonly Draft[]) {
  const sizes: number[] = [];
  let next = 0;
  const work = async () => {
    while (next < drafts.length) {
      const at = next++;
      sizes[at] = await counted(counter, drafts[at]);
    }
  };
  try {
    await Promise.all(Array.from({ length: lanes }, work));
  } catch (error) {
    next = drafts.length;
    throw error;
  }
  return sizes;
}
