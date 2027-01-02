import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import type { Session } from "@opencode/schema/session";
import type { Tool } from "@opencode/schema/tool";
import { Deferred, Effect, type Scope } from "effect";
import { cancelDetach, type Detached, type Inventory } from "../done/reload.ts";
import { status } from "../sessions/snooze/ledger.ts";
import type { Offered } from "./check.ts";
import type { ledger } from "./ledger.ts";
import type { candidate, Input } from "./offer.ts";
import type { Row } from "./rpc.ts";
import type { Saved, saves } from "./saved.ts";
import type { Ships } from "./set.ts";
import type { Proof } from "./yes.ts";

export type Run = {
  ctx: Plugin.Context;
  api: SessionApi<unknown>["form"];
  file: string;
  owned: Set<Entry>;
  scope: Scope.Scope;
  records: ReturnType<typeof ledger>;
  saves: ReturnType<typeof saves>;
  ships: Ships;
  typed: Map<string, { sessionID: Session.ID; callID: string }>;
  proofs: Map<string, Proof>;
  before: Inventory;
  closed?: boolean;
};

export const here = (run: Pick<Run, "ctx">, { directory, workspaceID }: { directory: string; workspaceID?: string }) =>
  directory === run.ctx.location.directory && workspaceID === run.ctx.location.workspaceID;

export type Entry = {
  context: Pick<Tool.Context, "sessionID" | "messageID" | "id" | "agent">;
  input: Input;
  local?: ReturnType<typeof candidate>;
  rows: readonly Offered[];
  chat?: { readonly messageID: string; admitted?: boolean; settled?: boolean };
  answered?: number;
  busy: number;
  sequence: number;
  startedAt: number;
  file: string;
  directory: string;
  workspaceID?: string;
  owner: Run;
  signal: Deferred.Deferred<Form.Answer | undefined>;
  withdrawal: Deferred.Deferred<void>;
  stop: Deferred.Deferred<void>;
  worker?: boolean;
  form?: Form.Info;
  confirmed?: boolean;
  openedAt?: number;
  sending?: boolean;
  delivered?: boolean;
  reason?: Row["reason"];
  offered?: boolean;
  detached?: Detached;
  restored?: Saved;
  kept?: boolean;
};

type Listener = (sessionID: string) => void;
const OFFERS = Symbol.for("opencode.publish.offers2");
const LISTENERS = Symbol.for("opencode.publish.released");
const ADMISSIONS = Symbol.for("opencode.publish.admissions");
const host = globalThis as typeof globalThis & {
  [OFFERS]?: Map<string, Entry>;
  [LISTENERS]?: Set<Listener>;
  [ADMISSIONS]?: Map<string, Promise<void>>;
};
export const offers = (host[OFFERS] ??= new Map<string, Entry>());
const listeners = (host[LISTENERS] ??= new Set());
const admissions = (host[ADMISSIONS] ??= new Map());

export function publishPending(sessionID: string): boolean {
  return offers.has(sessionID);
}

export const admission = (sessionID: string) => admissions.get(sessionID);

export const withdrawn = (entry: Entry) => !!entry.withdrawal && Deferred.isDoneUnsafe(entry.withdrawal);

export const answering = (entry: Entry) => entry.sending || !!entry.chat || Deferred.isDoneUnsafe(entry.signal);

export const unanswered = (entry: Entry) =>
  !!entry.withdrawal && !!entry.form && !!entry.confirmed && current(entry) && !withdrawn(entry) && !answering(entry);

export function tryReserveAdmission(sessionID: string, urgent = false) {
  if (admissions.has(sessionID)) return;
  const entry = offers.get(sessionID);
  if (entry && (!urgent || !unanswered(entry))) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  admissions.set(sessionID, promise);
  return () => {
    if (admission(sessionID) !== promise) return;
    admissions.delete(sessionID);
    resolve();
  };
}

export function registerOffer(entry: Entry) {
  const { sessionID } = entry.context;
  if (publishPending(sessionID) || admissions.has(sessionID) || status(entry.file, sessionID).held) return false;
  offers.set(sessionID, entry);
  entry.owner.owned.add(entry);
  return true;
}

export function onPublishReleased(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function release(entry: Entry) {
  const { sessionID } = entry.context;
  if (offers.get(sessionID) !== entry) return;
  cancelDetach(entry);
  offers.delete(sessionID);
  entry.owner.owned.delete(entry);
  for (const listener of listeners)
    void Promise.resolve()
      .then(() => listener(sessionID))
      .catch(() => undefined);
}

export function current(entry: Entry) {
  return offers.get(entry.context.sessionID) === entry && !Deferred.isDoneUnsafe(entry.stop);
}

export function reply(entry: Entry, id: string, at: number, answer?: Form.Answer) {
  if (entry.form?.id !== id || entry.sending || (answer === undefined && withdrawn(entry))) return;
  entry.answered ??= at;
  Deferred.doneUnsafe(entry.signal, Effect.succeed(structuredClone(answer)));
}

export function invalidate(entry: Entry, reason: Row["reason"]) {
  entry.reason ??= reason;
  Deferred.doneUnsafe(entry.stop, Effect.void);
}
