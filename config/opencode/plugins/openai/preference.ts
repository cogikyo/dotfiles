import { Session } from "@opencode/schema/session";
import { DateTime, Schema } from "effect";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isCollab } from "../collab/rules.ts";
import { located, opened } from "../mail/store.ts";
import {
  busy as runningTurn,
  decodeModel,
  type Defaults,
  included,
  resolved,
  saved,
  type Target,
} from "../sessions/choices.ts";
import { known, type Location } from "../sessions/locations.ts";
import { usageProviders } from "../usage/providers.ts";
import type { survey } from "./pool.ts";

export function preference(choice: ReturnType<typeof saved>, target?: Target) {
  if (choice === null) return;
  if (choice?.retired) return target?.openai;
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
type Turn = { busy: number; priority: Priority };
const host = globalThis as typeof globalThis & { [key]?: Map<string, Turn> };
const turns = (host[key] ??= new Map());

type Root = Parameters<typeof included>[1] & {
  location: Location;
  time: { created: number; busy?: number; idle?: number };
  agent?: string;
  model?: typeof Session.Info.Encoded.model;
};

function priority(channel: string, session: Root, choice: ReturnType<typeof saved>, agent?: string) {
  if (choice === null) throw new Error("openai: unreadable default");
  if (!choice?.retired) return preference(choice);
  const owner = session.agent ?? known(session.location)?.agent ?? agent;
  if (!isCollab(owner) || !included(channel, session)) return;
  return preference(choice, resolved(choice, session));
}

export function keep(channel: string, session: Root, before: Defaults | undefined) {
  if (!runningTurn(session) || turns.get(session.id)?.busy === session.time.busy) return;
  turns.set(session.id, { busy: session.time.busy!, priority: priority(channel, session, before) });
}

const metadata = Schema.decodeUnknownSync(Schema.fromJsonString(Session.Metadata));
type Running = Location & {
  id: string;
  agent: string | null;
  title: string | null;
  fork: string | null;
  metadata: string | null;
  model: string | null;
  busy: number;
  created: number;
};

export function preserve(channel: string, before: Defaults | undefined) {
  const running = opened(located(channel), (db) =>
    db
      .query<Running, []>(
        `SELECT id, agent, title, fork_session_id AS fork, metadata, model, directory, workspace_id AS workspaceID,
           time_busy AS busy, time_created AS created FROM session_v2
         WHERE parent_id IS NULL AND time_archived IS NULL AND time_busy > coalesce(time_idle, -1)`,
      )
      .all(),
  );
  for (const row of running) {
    if (turns.get(row.id)?.busy === row.busy) continue;
    keep(
      channel,
      {
        id: row.id,
        title: row.title ?? undefined,
        fork: row.fork,
        location: row,
        agent: row.agent ?? undefined,
        metadata: row.metadata ? metadata(row.metadata) : undefined,
        model: row.model ? decodeModel(row.model) : undefined,
        time: { busy: row.busy, created: row.created },
      },
      before,
    );
  }
}

export function release(id: string, through = Infinity) {
  if ((turns.get(id)?.busy ?? Infinity) <= through) turns.delete(id);
}

export function forRequest(channel: string, session: Session.Info, agent: string) {
  const { id, time } = session;
  const busy = time.busy && DateTime.toEpochMillis(time.busy);
  const turn = turns.get(id);
  const running = busy !== undefined && (!time.idle || busy > DateTime.toEpochMillis(time.idle));
  if (running && turn?.busy === busy) return turn.priority;
  const first = priority(
    channel,
    {
      id,
      parentID: session.parentID,
      title: session.title,
      fork: session.fork,
      agent: session.agent,
      model: session.model,
      metadata: session.metadata,
      location: session.location,
      time: { created: time.created && DateTime.toEpochMillis(time.created), archived: time.archived },
    },
    saved(),
    agent,
  );
  if (running) turns.set(id, { busy, priority: first });
  return first;
}

export function unavailable(id: string) {
  const turn = turns.get(id);
  if (turn?.priority) return turn.priority;
  return cogikyoFirst() ? "cogikyo-first" : null;
}
