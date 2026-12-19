import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Deferred, Effect, type Scope } from "effect";
import { type approve, withdraw } from "../guard/release.ts";
import type { ledger } from "./ledger.ts";
import type { candidate, Input } from "./offer.ts";
import type { Row } from "./rpc.ts";

export type Run = {
  ctx: Plugin.Context;
  api: SessionApi<unknown>["form"];
  file: string;
  owned: Set<Entry>;
  scope: Scope.Scope;
  records: ReturnType<typeof ledger>;
  closed?: boolean;
};

export type Entry = {
  context: Tool.Context;
  input: Input;
  local?: ReturnType<typeof candidate>;
  busy: number;
  startedAt: number;
  file: string;
  directory: string;
  workspaceID?: string;
  owner: Set<Entry>;
  ready: Deferred.Deferred<void>;
  signal: Deferred.Deferred<Form.Answer | undefined>;
  stop: Deferred.Deferred<void>;
  worker?: boolean;
  queued?: boolean;
  permit?: boolean;
  form?: Form.Info;
  confirmed?: boolean;
  sending?: boolean;
  delivered?: boolean;
  grant?: ReturnType<typeof approve>;
  reason?: Row["reason"];
  detached?: ReturnType<typeof setTimeout>;
};

type Listener = (sessionID: string) => void;
const OFFERS = Symbol.for("opencode.publish.offers");
const LISTENERS = Symbol.for("opencode.publish.released");
const host = globalThis as typeof globalThis & {
  [OFFERS]?: Map<string, Entry>;
  [LISTENERS]?: Set<Listener>;
};
export const offers = (host[OFFERS] ??= new Map());
const listeners = (host[LISTENERS] ??= new Set());

export function publishPending(sessionID: string): boolean {
  return offers.has(sessionID);
}

export function onPublishReleased(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function release(entry: Entry) {
  const { sessionID } = entry.context;
  if (offers.get(sessionID) !== entry) return;
  offers.delete(sessionID);
  entry.owner.delete(entry);
  for (const listener of listeners)
    void Promise.resolve()
      .then(() => listener(sessionID))
      .catch(() => undefined);
}

export function current(entry: Entry) {
  return offers.get(entry.context.sessionID) === entry && !Deferred.isDoneUnsafe(entry.stop);
}

export function reply(entry: Entry, id: string, answer?: Form.Answer) {
  if (entry.form?.id !== id || entry.sending) return;
  Deferred.doneUnsafe(entry.signal, Effect.succeed(structuredClone(answer)));
}

export function invalidate(entry: Entry, reason: Row["reason"]) {
  entry.reason ??= reason;
  Deferred.doneUnsafe(entry.stop, Effect.void);
  if (entry.grant) withdraw(entry.context.sessionID);
}
