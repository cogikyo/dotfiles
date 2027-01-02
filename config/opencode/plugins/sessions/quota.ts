import { rmSync } from "node:fs";
import { Schema } from "effect";
import type { Plugin } from "@opencode/plugin";
import { pooled, type Ref } from "../lanes/pick.ts";
import { located, opened } from "../mail/store.ts";
import { QuestionID, type Ask } from "../question/rpc.ts";
import { storage, type Target } from "./choices.ts";
import { parked } from "./park.ts";
import { fallback } from "./picks.ts";
import { limit } from "./rpc.ts";

const Cooldown = Schema.Struct({ at: Schema.Finite, until: Schema.Finite });
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Cooldown));

declare global {
  var sessionCooldowns: Map<string, typeof Cooldown.Type> | undefined;
}

const cooldowns = (globalThis.sessionCooldowns ??= new Map());
export const key = ({ providerID, id }: Ref) => `${pooled(providerID)}/${id}`;
const file = (model: Ref) => storage.file("limits", `${encodeURIComponent(key(model))}.json`);

export function exhausted(model: Ref, at: number, reset?: number) {
  const name = file(model);
  const mark = { at, until: reset ?? at + 10 * 60_000 };
  storage.write(name, mark);
  cooldowns.set(name, mark);
}

function reconcile(model: Ref, clearedThrough: number) {
  const name = file(model);
  const held = cooldowns.get(name) ?? storage.read(name, decode);
  if (!held) return;
  if (held.at <= clearedThrough || held.until <= Date.now()) {
    rmSync(name, { force: true });
    cooldowns.delete(name);
    return;
  }
  cooldowns.set(name, held);
  return held;
}

export function completed(model: Ref, at: number) {
  reconcile(model, at);
}

export function closedUntil(model: Ref, chosenAt = 0, roomAt = 0) {
  const held = reconcile(model, roomAt - 2 * 60_000);
  if (held && held.at > chosenAt) return held.until;
}

export const cooling = (model: Ref, chosenAt = 0, roomAt?: number) =>
  closedUntil(model, chosenAt, roomAt) !== undefined;

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
export function blocked(ctx: Plugin.Context, session: Session, target: Target) {
  const wait = waiting(session);
  const assigned = target.source === "default" && session.metadata?.waitRole === target.revision;
  if (!assigned && target.selectedAt > (session.time.busy ?? wait?.park.at ?? Infinity)) return false;
  if (wait) return true;
  if (session.outcome !== "failed") return false;
  const idle = opened(located(ctx.app.channel), (db) =>
    db
      .query<{ type: string }, [string]>(
        `SELECT data ->> '$.error.type' AS type FROM session_message WHERE session_id=? AND type='idle' ORDER BY seq DESC LIMIT 1`,
      )
      .get(session.id),
  );
  return !!idle && limit(idle);
}

const Restart = Schema.Struct({
  id: Schema.String,
  quota: Schema.String,
  reset: Schema.optionalKey(Schema.Finite),
  offer: Schema.optionalKey(
    Schema.Struct({
      id: QuestionID,
      model: Schema.String,
      open: Schema.mutable(Schema.Array(Schema.String)),
    }),
  ),
});
export type Restart = typeof Restart.Type;
const restart = Schema.is(Restart);

export function waiting(session: { id: string; metadata?: Readonly<Record<string, unknown>> }) {
  const park = parked(session.metadata);
  const input = session.metadata?.waitInput;
  if (park?.wake.kind === "wait" && park.by === session.id && restart(input))
    return { park, input, offerAt: park.wake.offerAt };
}

export const switchTo = (label: string) => `Switch to ${label}`;

export function question({ offer, reset }: Restart): Ask | undefined {
  if (!offer) return;
  const options = offer.open.flatMap((id) => fallback.filter(({ modelID }) => modelID === id));
  const date = reset === undefined ? undefined : new Date(reset);
  const day =
    date && date.toDateString() !== new Date().toDateString()
      ? date.toLocaleDateString("en-US", { month: "short", day: "numeric" })
      : undefined;
  const time = date?.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const when = time ? ` and resets${day ? ` on ${day}` : ""} at ${time}.` : ". The reset time is unknown.";
  return {
    header: "Usage limit",
    text: `${offer.model} hit its usage limit${when} ${options.length ? `Switch to ${options[0].label}?` : "No other model is available."}`,
    context: options.length
      ? "Switching continues this session now. You can also change the default model on the Dashboard."
      : time
        ? "This session will continue about a minute after the reset."
        : "There’s no reset time to schedule. Send a message or change models when you’re ready to continue.",
    approval: true,
    options: [
      ...options.map(({ label }, i) => ({ label: switchTo(label), recommended: i === 0 })),
      { label: time ? `Wait until ${day ? `${day}, ` : ""}${time}` : "Wait for the reset" },
    ],
  };
}
