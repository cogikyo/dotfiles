import { createHash } from "node:crypto";
import { Effect } from "effect";
import { isBlock, labels, slot } from "../collab/rules.ts";
import { extractFirstUserMessageText } from "./claude-auth/signing.js";
import type { Held, Kept, Store } from "./held.ts";

type Entry = { type?: string; text?: string };

type Tool = { name?: string; description?: string; cache_control?: unknown };

export type Draft = {
  model?: string;
  system: Entry[];
  tools?: Tool[];
  messages?: { role?: string; content?: string | Entry[] }[];
};

export type Turn = {
  sessionID: string;
  kind: string;
  agent: string;
  account: string;
  ttl: number;
  source: string | undefined;
};

export type Staged = { draft: Draft; commit: (started: number) => void };

const signals = ["account", "model", "agent", "head", "toolset"] as const;

type Signals = Pick<Kept, (typeof signals)[number]>;

const idle = () => {};

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function promptIn(draft: Draft, source: string | undefined) {
  return source ? draft.system.findIndex((entry) => entry.text === source) : -1;
}

function spot(entry: Entry) {
  return entry.text === slot || isBlock(entry.text);
}

function rulesIn(system: Entry[]) {
  return system.find((entry) => isBlock(entry.text))?.text ?? null;
}

function toolsIn({ tools = [] }: Draft) {
  return JSON.stringify(tools, (key, value) => (key === "cache_control" ? undefined : value));
}

function toolsetIn({ tools = [] }: Draft) {
  return digest(
    JSON.stringify(tools, (key, value) =>
      key === "cache_control" || (key === "description" && typeof value === "string") ? undefined : value,
    ),
  );
}

function cold(prev: Held | undefined, current: Signals, now: number) {
  if (!prev) return "new";
  if (prev.until <= now) return "expired";
  return signals.find((key) => prev[key] !== current[key]);
}

function changed(prev: Held | undefined, next: Omit<Kept, "since">) {
  if (!prev) return [];
  return (["prompt", "tools", "rules"] as const).filter(
    (part) => prev[part] !== next[part] && (part !== "prompt" || (prev.prompt !== null && next.prompt !== null)),
  );
}

function pin(system: Entry[], kept: string | null) {
  if (kept === null) return system.filter((entry) => !spot(entry));
  const at = system.findIndex(spot);
  return at < 0 ? [...system, { type: "text", text: kept }] : system.with(at, { ...system[at], text: kept });
}

function strip(draft: Draft): Draft {
  if (!draft.system.some((entry) => entry.text === slot)) return draft;
  return { ...draft, system: draft.system.filter((entry) => entry.text !== slot) };
}

function apply(draft: Draft, at: number, kept: Kept): Draft {
  const { system, tools } = draft;
  const held: Tool[] = JSON.parse(kept.tools);
  return {
    ...draft,
    system: at >= 0 && kept.prompt !== null ? system.with(at, { ...system[at], text: kept.prompt }) : system,
    tools: tools?.map(({ cache_control }, index) => ({ ...held[index], cache_control })),
  };
}

function signalsOf(draft: Draft, turn: Turn): Signals {
  return {
    account: turn.account,
    model: draft.model ?? "",
    agent: turn.agent,
    head: digest(extractFirstUserMessageText(draft.messages ?? [])),
    toolset: toolsetIn(draft),
  };
}

export function freezing(
  log: (effect: Effect.Effect<void>) => void,
  sent: (turn: Turn, files: string[]) => void,
  { held, save }: Store = { held: new Map(), save: idle },
) {
  const report = (turn: Turn, reason: string, missing: boolean, parts: readonly string[]) => {
    const { sessionID, agent } = turn;
    if (missing) log(Effect.logWarning("anthropic: agent prompt not in request", { sessionID, agent }));
    if (parts.length > 0)
      log(Effect.logInfo("anthropic: prompt refreshed", { sessionID, reason, parts: parts.join(",") }));
  };

  const publish = (turn: Turn, kept: Kept, started: number) => {
    const latest = held.get(turn.sessionID);
    if (latest && latest.started > started) return false;
    for (const [sessionID, entry] of held) if (entry.until <= started) held.delete(sessionID);
    const next = { ...kept, started, until: started + turn.ttl };
    held.set(turn.sessionID, next);
    save(turn.sessionID, next);
    return true;
  };

  const stage = (draft: Draft, turn: Turn, now: number): Staged => {
    if (turn.kind === "title") return { draft, commit: idle };
    const prev = held.get(turn.sessionID);
    const current = signalsOf(draft, turn);
    const reason = cold(prev, current, now);
    const warm = reason ? undefined : prev;
    if (warm) {
      const frozen = apply(draft, promptIn(draft, turn.source), warm);
      if (turn.kind !== "primary") return { draft: frozen, commit: idle };
      const staged = { ...frozen, system: pin(frozen.system, warm.rules) };
      return {
        draft: staged,
        commit: (started) => {
          if (publish(turn, warm, started)) sent(turn, labels(staged.system));
        },
      };
    }
    if (turn.kind !== "primary" || !reason) return { draft, commit: idle };
    const at = promptIn(draft, turn.source);
    const next = {
      ...current,
      prompt: (at >= 0 && turn.source) || null,
      tools: toolsIn(draft),
      rules: rulesIn(draft.system),
    };
    return {
      draft,
      commit: (started) => {
        if (!publish(turn, { ...next, since: started }, started)) return;
        report(turn, reason, Boolean(turn.source) && at < 0, changed(prev, next));
        sent(turn, labels(draft.system));
      },
    };
  };

  return (draft: Draft, turn: Turn, now = Date.now()): Staged => {
    const staged = stage(draft, turn, now);
    return { ...staged, draft: strip(staged.draft) };
  };
}
