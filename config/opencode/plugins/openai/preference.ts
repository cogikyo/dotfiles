import type { Session } from "@opencode/schema/session";
import { DateTime } from "effect";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isCollab } from "../collab/rules.ts";
import { located, opened } from "../mail/store.ts";
import { type Default, explicit, included, resolved, saved } from "../sessions/choices.ts";
import { known } from "../sessions/locations.ts";
import { usageProviders } from "../usage/providers.ts";
import type { survey } from "./pool.ts";

export function preference(choice: ReturnType<typeof saved>) {
  if (choice === null) return;
  if (choice?.openai !== undefined) return choice.openai ?? undefined;
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (existsSync(join(state, "opencode", "openai-cogikyo-first"))) return "cogikyo-first";
}

export const cogikyoFirst = () => preference(saved()) === "cogikyo-first";

type Priority = ReturnType<typeof preference>;
export const card = (first: NonNullable<Priority>) =>
  first === usageProviders.openaiTrend.id ? first : usageProviders.openai.id;

export function preferred(list: Awaited<ReturnType<typeof survey>>, id: string = usageProviders.openai.id) {
  return list.find((item) => item.open && item.id === id) ?? list.find(({ open }) => open);
}

const key = Symbol.for("opencode.openai.turns");
type Turn = { busy: number; priority: Priority } | { busy: number; before: Default };
const host = globalThis as typeof globalThis & { [key]?: Map<string, Turn> };
const turns = (host[key] ??= new Map());

function priority(channel: string, session: Session.Info, agent: string, choice: ReturnType<typeof saved>) {
  if (choice === null) throw new Error("openai: unreadable default");
  const wanted = preference(choice);
  if (!choice || !wanted || wanted === "cogikyo-first") return wanted;
  const owner = session.agent ?? known(session.location)?.agent ?? agent;
  if (!isCollab(owner) || session.revert || !included(channel, session)) return;
  if (
    choice.model.providerID === usageProviders.openai.id &&
    resolved(choice, session.id, explicit(session)) === choice
  )
    return wanted;
}

export function preserve(channel: string, before: Default | undefined) {
  const running = opened(located(channel), (db) =>
    db
      .query<{ id: string; busy: number }, []>(
        "SELECT id, time_busy AS busy FROM session_v2 WHERE time_busy > coalesce(time_idle, -1)",
      )
      .all(),
  );
  const first = preference(before);
  for (const { id, busy } of running) {
    if (turns.get(id)?.busy !== busy) turns.set(id, before?.openai ? { busy, before } : { busy, priority: first });
  }
}

export function release(id: string, through = Infinity) {
  if ((turns.get(id)?.busy ?? Infinity) <= through) turns.delete(id);
}

export function forRequest(channel: string, session: Session.Info, agent: string) {
  const { id, time } = session;
  const busy = time.busy && DateTime.toEpochMillis(time.busy);
  if (busy === undefined || (time.idle && busy <= DateTime.toEpochMillis(time.idle)))
    return priority(channel, session, agent, saved());
  const turn = turns.get(id);
  if (turn?.busy === busy && "priority" in turn) return turn.priority;
  const choice = turn?.busy === busy ? turn.before : saved();
  const first = priority(channel, session, agent, choice);
  turns.set(id, { busy, priority: first });
  return first;
}

export function unavailable(id: string) {
  const turn = turns.get(id);
  if (turn && "priority" in turn && turn.priority) return turn.priority;
  return cogikyoFirst() ? "cogikyo-first" : null;
}
