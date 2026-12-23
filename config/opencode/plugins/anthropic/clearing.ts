import type { Plugin } from "@opencode/plugin";
import type { Session } from "@opencode/schema/session";
import { Effect, Schema } from "effect";
import { claudeAccounts } from "./accounts.ts";

const current = { trigger: 200_000, least: 100_000 };
const unrecorded = { trigger: 150_000, least: 50_000 };

const Stretch = Schema.Struct({ first: Schema.String, trigger: Schema.Int, least: Schema.Int });
const isStretch = Schema.is(Stretch);

type Limits = Pick<typeof Stretch.Type, "trigger" | "least">;

export type Policy = Limits & { first?: string };

const claude = new Set<string>(Object.values(claudeAccounts).map(({ id }) => id));
const keyOf = (sessionID: string) => `clearing/${sessionID}`;

// Match the wire-name rewrite in claude-auth/transforms.js; mismatches silently lose clearing protection.
const kept = ["mcp_Question", "mcp_Questions", "mcp_Subagent", "mcp_Skill"];

type Block = { type?: string; id?: string; name?: string };

type Body = {
  tools?: Block[];
  messages?: { content?: unknown }[];
  context_management?: { edits?: unknown[] };
};

type Applied = { cleared_tool_uses?: number; cleared_input_tokens?: number };

function uses(body: Body): Block[] {
  return (body.messages ?? []).flatMap(({ content }) =>
    Array.isArray(content) ? content.filter((block: Block) => block.type === "tool_use") : [],
  );
}

function excluded(body: Body) {
  const used = new Set([...(body.tools ?? []), ...uses(body)].map(({ name }) => name));
  return kept.filter((name) => used.has(name));
}

function total(applied: Applied[], key: keyof Applied) {
  return applied.reduce((sum, entry) => sum + (entry[key] ?? 0), 0);
}

function parseApplied(line: string): Applied[] | undefined {
  if (!line.startsWith("data:") || !line.includes('"message_delta"')) return;
  const data = JSON.parse(line.slice(5));
  if (data.type === "message_delta") return data.context_management?.applied_edits ?? [];
}

export function clearing(
  { session, storage }: Pick<Plugin.Context, "session" | "storage">,
  log: (effect: Effect.Effect<void>) => void,
) {
  const warn = (stage: string, error: unknown) =>
    log(Effect.logWarning("anthropic: tool clearing failed", { stage, error: String(error) }));

  const replied = async (sessionID: Session.ID) => {
    const history = await session.context({ sessionID });
    return history.some((message) => message.type === "assistant" && claude.has(message.model.providerID));
  };

  const record = (sessionID: string, stretch: typeof Stretch.Type) =>
    storage.set(keyOf(sessionID), stretch).catch((error: unknown) => warn("save", error));

  return {
    async policy(sessionID: Session.ID, body: Body): Promise<Policy> {
      const ids = uses(body).flatMap(({ id }) => id ?? []);
      if (ids.length === 0) return current;
      try {
        const saved = await storage.get(keyOf(sessionID));
        if (!isStretch(saved)) return { ...((await replied(sessionID)) ? unrecorded : current), first: ids[0] };
        if (!ids.includes(saved.first)) return { ...current, first: ids[0] };
        return { trigger: saved.trigger, least: saved.least };
      } catch (error) {
        warn("load", error);
        return current;
      }
    },

    inject(body: string, { trigger, least }: Limits) {
      try {
        const parsed: Body = JSON.parse(body);
        const exclude = excluded(parsed);
        parsed.context_management ??= {};
        parsed.context_management.edits = [
          ...(parsed.context_management.edits ?? []),
          {
            type: "clear_tool_uses_20250919",
            trigger: { type: "input_tokens", value: trigger },
            keep: { type: "tool_uses", value: 5 },
            clear_at_least: { type: "input_tokens", value: least },
            ...(exclude.length > 0 && { exclude_tools: exclude }),
          },
        ];
        return JSON.stringify(parsed);
      } catch (error) {
        warn("request", error);
        return body;
      }
    },

    watch({ policy }: { policy?: Policy }, sessionID: string, response: Response) {
      if (!policy || !response.ok || !response.body) return response;
      const { first, trigger, least } = policy;
      try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = "";
        let applied: Applied[] | undefined;
        const scan = (line: string) => {
          const found = parseApplied(line);
          if (found) applied = found;
        };
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) {
              try {
                text += decoder.decode();
                scan(text);
                if (applied?.length) {
                  log(
                    Effect.logInfo("anthropic: tool results cleared", {
                      sessionID,
                      toolUses: total(applied, "cleared_tool_uses"),
                      inputTokens: total(applied, "cleared_input_tokens"),
                      trigger,
                    }),
                  );
                }
                if (applied && first)
                  void record(sessionID, { first, ...(applied.length > 0 ? { trigger, least } : current) });
              } catch (error) {
                warn("response", error);
              }
              controller.close();
              return;
            }
            try {
              text += decoder.decode(value, { stream: true });
              const lines = text.split("\n");
              text = lines.pop() ?? "";
              for (const line of lines) scan(line);
            } catch (error) {
              warn("response", error);
            }
            controller.enqueue(value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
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
