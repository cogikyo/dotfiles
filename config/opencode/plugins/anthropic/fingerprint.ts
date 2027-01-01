import { createHash } from "node:crypto";
import { Effect } from "effect";
import { isBlock } from "../collab/rules.ts";
import { SYSTEM_IDENTITY } from "./claude-auth/transforms.js";

const LOSS_FLOOR = 10_000;
const LOSS_RATIO = 0.5;
const BILLING_PREFIX = "x-anthropic-billing-header";

type Section = { hash: string; label?: string };
export type Sections = ReadonlyMap<string, Section>;

type Snapshot = {
  sections: Sections;
  account: string;
  total: number;
  cleared: number;
  deleted: number;
  started: number;
};

type Sent = { sections?: Sections; account: { id: string }; model: string; started: number };

type Turn = { sessionID: string; kind: string };

type Usage = {
  input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_creation?: { ephemeral_5m_input_tokens?: unknown; ephemeral_1h_input_tokens?: unknown } | null;
  output_tokens?: unknown;
};

type Applied = { cleared_tool_uses?: unknown; cleared_input_tokens?: unknown };

type TransformationItem = {
  type?: unknown;
  action?: unknown;
  reason?: unknown;
  drop_reason?: unknown;
  count?: unknown;
  dropped_blocks?: unknown;
  dropped_count?: unknown;
  block_count?: unknown;
  blocks?: unknown;
  indices?: unknown;
  block_indices?: unknown;
};

type EventPayload = {
  type?: string;
  stop_reason?: string;
  message?: { usage?: Usage; input_transformations?: unknown };
  usage?: Usage;
  input_transformations?: unknown;
  context_management?: { applied_edits?: unknown };
};

type Body = {
  tools?: unknown[];
  system?: unknown[];
  messages?: { role?: string }[];
};

type Parsed = {
  input?: number;
  read?: number;
  write?: number;
  write5m?: number;
  write1h?: number;
  output?: number;
  cleared: number;
  deleted: number;
  dropped: Record<string, number>;
  sawTransformations: boolean;
  loggedDropped: boolean;
  loggedUsage: boolean;
  seen: boolean;
};

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function entryText(entry: unknown) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && "text" in entry && typeof entry.text === "string") return entry.text;
  return "";
}

function extractMoved(system: unknown) {
  const movedTexts: string[] = [];
  let movedCache: unknown;
  if (!Array.isArray(system)) return { movedTexts, movedCache };
  for (const entry of system) {
    const text = entryText(entry);
    const cache = entry && typeof entry === "object" && "cache_control" in entry ? entry.cache_control : undefined;
    if (text.startsWith(SYSTEM_IDENTITY) && text.length > SYSTEM_IDENTITY.length) {
      const rest = text.slice(SYSTEM_IDENTITY.length).replace(/^\n+/, "");
      if (rest.length > 0) {
        movedTexts.push(rest);
        movedCache = cache ?? movedCache;
      }
      continue;
    }
    if (text.startsWith(BILLING_PREFIX) || text.startsWith(SYSTEM_IDENTITY)) continue;
    if (text.length > 0) {
      movedTexts.push(text);
      movedCache = cache ?? movedCache;
    }
  }
  return { movedTexts, movedCache };
}

function systemLabel(entry: unknown) {
  const text = entryText(entry);
  if (text.startsWith(BILLING_PREFIX)) return "billing";
  if (text.startsWith(SYSTEM_IDENTITY)) return "identity";
}

function mergedLabel(text: string, index: number) {
  if (index === 0) return "agent";
  if (text.startsWith("# Your Model\n")) return "model";
  if (isBlock(text)) return "collab-model";
  if (text.startsWith("Instructions from:") || text.includes("\nInstructions from:") || text.startsWith("<env>"))
    return "instructions";
  if (text.startsWith("Focus is ") || text.startsWith("Focus state is unavailable")) return "focus";
  if (text.startsWith("Summary rules for this session:")) return "compact";
  if (text.startsWith('This session is attached to the artifact "')) return "artifact";
  if (text.startsWith("Orchestrator mode: ")) return "retitle";
}

function diff(prev: Sections, curr: Sections) {
  const keys = new Set([...prev.keys(), ...curr.keys()]);
  const changed: string[] = [];
  for (const key of keys) {
    const before = prev.get(key);
    const after = curr.get(key);
    if (before?.hash === after?.hash) continue;
    const label = after?.label ?? before?.label;
    changed.push(label ? `${key}(${label})` : key);
  }
  return changed;
}

function applyUsage(state: Parsed, usage: Usage | undefined) {
  if (!usage || typeof usage !== "object") return;
  if (typeof usage.input_tokens === "number") {
    state.input = usage.input_tokens;
    state.seen = true;
  }
  if (typeof usage.cache_read_input_tokens === "number") {
    state.read = usage.cache_read_input_tokens;
    state.seen = true;
  }
  if (typeof usage.cache_creation_input_tokens === "number") {
    state.write = usage.cache_creation_input_tokens;
    state.seen = true;
  }
  const { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens } = usage.cache_creation ?? {};
  if (typeof ephemeral_5m_input_tokens === "number") state.write5m = ephemeral_5m_input_tokens;
  if (typeof ephemeral_1h_input_tokens === "number") state.write1h = ephemeral_1h_input_tokens;
  if (typeof usage.output_tokens === "number") state.output = usage.output_tokens;
}

function applyEdits(state: Parsed, edits: unknown) {
  if (edits === undefined) return;
  const total = (key: keyof Applied) =>
    Array.isArray(edits)
      ? edits.reduce<number>((sum, entry: Applied) => sum + (typeof entry?.[key] === "number" ? entry[key] : 0), 0)
      : 0;
  state.cleared = total("cleared_tool_uses");
  state.deleted = total("cleared_input_tokens");
}

function dropCount(item: TransformationItem) {
  for (const field of [item.count, item.dropped_blocks, item.dropped_count, item.block_count]) {
    if (typeof field === "number" && field > 0) return field;
  }
  for (const list of [item.blocks, item.dropped_blocks, item.indices, item.block_indices]) {
    if (Array.isArray(list)) return list.length;
  }
  return 1;
}

function isDroppedItem(item: TransformationItem) {
  const action = typeof item.action === "string" ? item.action.toLowerCase() : "";
  const reason = typeof item.reason === "string" ? item.reason.toLowerCase() : "";
  const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
  if (action && !action.includes("drop") && !action.includes("remove")) {
    return reason.includes("binding") || reason.includes("mismatch") || reason.includes("drop");
  }
  return Boolean(reason || type || action);
}

function dropReason(item: TransformationItem) {
  for (const field of [item.reason, item.drop_reason, item.type]) {
    if (typeof field === "string" && field) return field;
  }
  return "unknown";
}

function addDropped(state: Parsed, raw: unknown) {
  if (!Array.isArray(raw) || raw.length === 0) return;
  let added = false;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item: TransformationItem = entry;
    if (!isDroppedItem(item)) continue;
    const count = dropCount(item);
    if (count > 0) {
      const reason = dropReason(item);
      state.dropped[reason] = (state.dropped[reason] ?? 0) + count;
      added = true;
    }
  }
  if (added) state.sawTransformations = true;
}

function parseEvent(state: Parsed, raw: string) {
  try {
    const data: EventPayload = JSON.parse(raw);
    if (data.type === "message_start") {
      applyUsage(state, data.message?.usage);
      addDropped(state, data.message?.input_transformations);
    } else if (data.type === "message_delta") {
      applyUsage(state, data.usage);
      if (!state.sawTransformations) addDropped(state, data.input_transformations);
      applyEdits(state, data.context_management?.applied_edits);
    }
    return data.type;
  } catch {}
}

function hasDropped(dropped: Record<string, number>) {
  return Object.keys(dropped).length > 0;
}

function captureSections(beforeSystem: unknown, afterBody: string): Sections {
  const after: Body = JSON.parse(afterBody);
  const sections = new Map<string, Section>();
  sections.set("tools", { hash: hash(JSON.stringify(after.tools ?? [])) });
  for (const [index, entry] of (after.system ?? []).entries()) {
    sections.set(`system[${index}]`, { hash: hash(JSON.stringify(entry)), label: systemLabel(entry) });
  }
  if (Array.isArray(after.messages) && after.messages.some((message) => message?.role === "user")) {
    const { movedTexts, movedCache } = extractMoved(beforeSystem);
    for (const [index, text] of movedTexts.entries()) {
      sections.set(`merged[${index}]`, { hash: hash(text), label: mergedLabel(text, index) });
    }
    if (movedTexts.length > 0) {
      sections.set("merged.cache", { hash: hash(JSON.stringify(movedCache ?? null)) });
    }
  }
  return sections;
}

function wrapBody(
  body: ReadableStream<Uint8Array>,
  contentType: string,
  hooks: {
    accept: () => void;
    onDropped: (parsed: Parsed) => void;
    onDone: (parsed: Parsed) => void;
    onStopped: (parsed: Parsed) => void;
    onError: (error: unknown) => void;
  },
) {
  const isEventStream = contentType.includes("text/event-stream") || !contentType.includes("application/json");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parsed: Parsed = {
    cleared: 0,
    deleted: 0,
    dropped: {},
    sawTransformations: false,
    loggedDropped: false,
    loggedUsage: false,
    seen: false,
  };
  let text = "";
  let settled = false;
  const scan = (line: string) => {
    if (!line.startsWith("data:")) return;
    if (!/"(?:message_start|message_delta|message_stop|error)"/u.test(line)) return;
    const type = parseEvent(parsed, line.slice(5));
    if (!settled && type === "message_stop") hooks.accept();
    if (type === "message_stop" || type === "error") settled = true;
    hooks.onDropped(parsed);
  };
  // Pull through rather than tee() so a consumer cancel aborts the upstream fetch.
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        hooks.onStopped(parsed);
        throw error;
      });
      if (done) {
        try {
          text += decoder.decode();
          if (!isEventStream) {
            const data: EventPayload = JSON.parse(text);
            if (data.type === "message" && data.stop_reason) hooks.accept();
            applyUsage(parsed, data.usage);
            addDropped(parsed, data.input_transformations);
            applyEdits(parsed, data.context_management?.applied_edits);
          } else {
            scan(text);
          }
          hooks.onDone(parsed);
        } catch (error) {
          hooks.onError(error);
        }
        controller.close();
        return;
      }
      try {
        text += decoder.decode(value, { stream: true });
        if (isEventStream) {
          const lines = text.split("\n");
          text = lines.pop() ?? "";
          for (const line of lines) scan(line);
        }
      } catch (error) {
        hooks.onError(error);
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      hooks.onStopped(parsed);
      return reader.cancel(reason);
    },
  });
}

const LAST = Symbol.for("opencode.anthropic.fingerprints");

function shared() {
  const host = globalThis as typeof globalThis & { [LAST]?: Map<string, Snapshot> };
  return (host[LAST] ??= new Map());
}

export function fingerprinting(log: (effect: Effect.Effect<void>) => void) {
  const last = shared();
  const warn = (stage: string, error: unknown) =>
    log(Effect.logWarning("anthropic: prefix fingerprint failed", { stage, error: String(error) }));

  const emitDropped = (state: Parsed, sessionID: string, account: string) => {
    if (state.loggedDropped || !hasDropped(state.dropped)) return;
    state.loggedDropped = true;
    log(Effect.logInfo("anthropic: thinking dropped", { sessionID, account, dropped: { ...state.dropped } }));
  };

  const emitUsage = (state: Parsed, { sessionID, kind }: Turn, { account, model }: Sent, stopped = false) => {
    if (state.loggedUsage || !state.seen) return;
    state.loggedUsage = true;
    const { input, read, write5m, write1h, output } = state;
    log(
      Effect.logInfo("anthropic: usage", {
        sessionID,
        account: account.id,
        model,
        kind,
        input,
        read,
        write5m,
        write1h,
        output,
        ...(stopped && { stopped }),
      }),
    );
  };

  const compare = (state: Parsed, sessionID: string, sent: Pick<Snapshot, "sections" | "account" | "started">) => {
    if (!state.seen) return;
    const { sections, account, started } = sent;
    const { input = 0, read = 0, write = 0, cleared, deleted } = state;
    const prev = last.get(sessionID);
    last.set(sessionID, { sections, account, total: input + read + write, cleared, deleted, started });
    if (!prev) return;
    const removed = Math.max(0, deleted - prev.deleted);
    const expected = prev.total - removed;
    if (expected < LOSS_FLOOR || read >= LOSS_RATIO * expected) return;
    const changed = diff(prev.sections, sections);
    log(
      Effect.logInfo("anthropic: prefix loss", {
        sessionID,
        account,
        prevAccount: prev.account,
        gap: Math.round((started - prev.started) / 1000),
        expected,
        removed,
        read,
        write,
        changed: changed.length > 0 ? changed.join(",") : "none",
        prevCleared: prev.cleared,
        cleared,
        dropped: { ...state.dropped },
      }),
    );
  };

  return {
    capture(kind: string, beforeSystem: unknown, afterBody: string | undefined): Sections | undefined {
      if (kind !== "primary" || !afterBody) return;
      try {
        return captureSections(beforeSystem, afterBody);
      } catch (error) {
        warn("request", error);
      }
    },

    watch(state: Sent, turn: Turn, response: Response, accept: () => void) {
      if (!response.ok || !response.body) return response;
      const { sections, account, model, started } = state;
      const sent = { sections, account, model, started };
      try {
        const stream = wrapBody(response.body, response.headers.get("content-type") ?? "", {
          accept,
          onDropped: (parsed) => {
            if (sections) emitDropped(parsed, turn.sessionID, account.id);
          },
          onDone: (parsed) => {
            emitUsage(parsed, turn, sent);
            if (sections) compare(parsed, turn.sessionID, { sections, account: account.id, started });
          },
          onStopped: (parsed) => emitUsage(parsed, turn, sent, true),
          onError: (error) => warn("response", error),
        });
        return new Response(stream, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      } catch (error) {
        warn("response", error);
        return response;
      }
    },
  };
}
