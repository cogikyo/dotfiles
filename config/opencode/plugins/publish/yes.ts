import type { SessionPrompt } from "@opencode/plugin/effect/session";
import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { asSent } from "../done/state.ts";
import { opened } from "../mail/store.ts";
import { halted, holds, humanInput, humanUser, stopped } from "../sessions/hold.ts";
import { namespace } from "../sessions/snooze/key.ts";
import { status } from "../sessions/snooze/ledger.ts";
import { reviewing } from "../workflow/review.ts";
import { bound } from "./answer.ts";
import { his, lasting, valid } from "./history.ts";
import { digest, type Prompt, send } from "./item.ts";
import { ordinary } from "./offer.ts";
import { type Entry, offers, type Run, unanswered } from "./pending.ts";
import { here, submit } from "./restore.ts";
import { heard } from "./said.ts";

export type Proof = {
  messageID: string;
  callID: string;
  form: string;
  metadata: Record<string, unknown>;
  text: string;
  at: number;
  generation?: string;
  admitted?: boolean;
  closed?: boolean;
};

const plain = ({ text, files, skills, agents }: Prompt) =>
  !!text.trim() && !files?.length && !skills?.length && !agents?.length && !/^[!/]/u.test(text.trimStart());

function matches(entry: Entry, form: string, post: unknown) {
  const offer = bound(entry, form);
  return ordinary(offer.items) && isDeepStrictEqual(post, { form, digest: digest(offer) });
}

const answered = (data: "data" | "payload") => `(type = 'synthetic' AND ${data} ->> '$.metadata.state' = 'answered'
  AND CASE ${data} ->> '$.metadata.source'
    WHEN 'question' THEN coalesce(${data} ->> '$.metadata.by', 'user') = 'user'
    WHEN 'publish' THEN 1 END)`;
const waiting = `SELECT 1 FROM session_inbox WHERE session_id = ?1
  AND (type = 'move' OR ${his("payload")} OR ${answered("payload")}) LIMIT 1`;
const steer = `
  SELECT id, seq, data FROM session_message m
  WHERE session_id = ?1 AND id = ?2 AND ${humanInput("data", "lab")}
    AND EXISTS (SELECT 1 FROM session_v2 WHERE id = ?1
      AND time_busy > coalesce(time_idle,-1) AND m.time_created >= time_busy)
    AND (SELECT id FROM session_message WHERE session_id = ?1 AND seq > m.seq
      AND type = 'assistant' ORDER BY seq DESC LIMIT 1) = ?3
    AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1 AND seq > m.seq
      AND (type IN ('idle','compaction','location-switched') OR ${his("data")} OR ${answered("data")}
        OR (type = 'synthetic' AND data ->> '$.metadata.source' = 'publish')))`;

function available(entry: Entry) {
  const {
    file,
    context: { sessionID },
  } = entry;
  if (reviewing(file, sessionID)) return false;
  return opened(file, (db) => {
    const row = db
      .query<{ metadata: string | null }, [string]>("SELECT metadata FROM session_v2 WHERE id=?")
      .get(sessionID);
    if (!row || db.query("SELECT 1 FROM kv WHERE key GLOB ? LIMIT 1").get(namespace("guests") + "limited/*"))
      return false;
    const root = { id: sessionID, metadata: JSON.parse(row.metadata ?? "{}") };
    const stop = stopped(root);
    return !(stop && stop.at >= entry.startedAt) && !holds(db, root) && !db.query(waiting).get(sessionID);
  });
}

const sender = Schema.decodeUnknownOption(
  Schema.Struct({ kind: Schema.Literal("owner"), device: Schema.Literals(["phone", "desktop", "shared"]) }),
  { onExcessProperty: "error" },
);

function owner(messageID: string, metadata: Record<string, unknown>, openedAt: number, at: number) {
  const { origin, seen_at: seen, ...rest } = metadata;
  if (Object.keys(rest).some((key) => key !== "post" && key !== "sender") || !humanUser(messageID, rest)) return false;
  if (Object.hasOwn(rest, "sender") && Option.isNone(sender(rest.sender))) return false;
  if (origin !== undefined && origin !== "lab") return false;
  if (origin === undefined && seen === undefined) return true;
  return typeof seen === "number" && Number.isSafeInteger(seen) && seen > openedAt && seen <= at;
}

function remember(run: Run, { sessionID, messageID, prompt, metadata, delivery }: SessionPrompt) {
  const entry = offers.get(sessionID);
  const at = Date.now();
  if (
    !entry ||
    entry.owner !== run ||
    !entry.form ||
    !entry.openedAt ||
    !unanswered(entry) ||
    !metadata?.post ||
    delivery !== "steer" ||
    !plain(prompt) ||
    !owner(messageID, metadata, entry.openedAt, at) ||
    !matches(entry, entry.form.id, metadata.post)
  )
    return;
  const { generation, held } = status(run.file, sessionID);
  if (held || !available(entry) || !valid(entry)) return;
  run.proofs.set(sessionID, {
    messageID,
    callID: entry.context.id,
    form: entry.form.id,
    metadata: structuredClone(metadata),
    text: prompt.text,
    at,
    generation,
  });
}

export const prompt = (run: Run, event: SessionPrompt) => {
  run.proofs.delete(event.sessionID);
  if (send(event.prompt.text)) return heard(run, event);
  return Effect.try(() => remember(run, event)).pipe(
    Effect.catch(() =>
      Effect.logWarning("publish: could not bind chat to an open card", { sessionID: event.sessionID }),
    ),
  );
};

function confirms(context: Tool.Context, proof: Proof, entry: Entry, form: string | undefined) {
  const run = entry.owner;
  const { sessionID } = context;
  const age = Date.now() - proof.at;
  if (
    run.closed ||
    run.proofs.get(sessionID) !== proof ||
    !proof.closed ||
    age < 0 ||
    age > 600_000 ||
    !here(run, entry) ||
    form !== proof.form ||
    !matches(entry, form, proof.metadata.post) ||
    !available(entry) ||
    !lasting(entry) ||
    proof.generation !== status(run.file, sessionID).generation
  )
    return false;
  return opened(run.file, (db) => {
    const row = db
      .query<{ id: string; seq: number; data: string }, [string, string, string]>(steer)
      .get(sessionID, proof.messageID, context.messageID);
    if (!row || halted(db, sessionID, row)) return false;
    const user = JSON.parse(row.data);
    return plain(user) && user.text === proof.text && isDeepStrictEqual(user.metadata, proof.metadata);
  });
}

export const yes = Effect.fn("publish.yes")(function* (run: Run, context: Tool.Context, words: string) {
  const { sessionID } = context;
  const proof = run.proofs.get(sessionID);
  if (
    context.agent !== "collab" ||
    context.automation ||
    context.codemode ||
    !proof?.admitted ||
    proof.text !== words ||
    !asSent(run.file, context, { yes: words }, "publish")
  )
    return yield* new Tool.Error({
      message: "No matching approval. Use only Cullyn's whole direct message about the open Publish card.",
    });
  const { callID, messageID, at } = proof;
  const why = yield* submit(run, { sessionID, callID, messageID, at }, (entry, form) =>
    confirms(context, proof, entry, form),
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (run.proofs.get(sessionID) === proof) run.proofs.delete(sessionID);
      }),
    ),
  );
  if (why)
    return yield* new Tool.Error({
      message: `Publish did not accept that yes: ${why}. Check the current state before offering again.`,
    });
  return { content: "Publish accepted that message for the whole set. Its result will follow." };
});
