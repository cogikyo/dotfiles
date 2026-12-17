import { Effect } from "effect";

const edit = {
  type: "clear_tool_uses_20250919",
  trigger: { type: "input_tokens", value: 150_000 },
  keep: { type: "tool_uses", value: 5 },
  clear_at_least: { type: "input_tokens", value: 50_000 },
};

// Match the wire-name rewrite in claude-auth/transforms.js; mismatches silently lose clearing protection.
const kept = ["mcp_Question", "mcp_Questions", "mcp_Subagent", "mcp_Skill"];

type Block = { type?: string; name?: string };

type Body = {
  tools?: Block[];
  messages?: { content?: unknown }[];
  context_management?: { edits?: unknown[] };
};

type Applied = { cleared_tool_uses?: number; cleared_input_tokens?: number };

function excluded(body: Body) {
  const used = new Set([
    ...(body.tools ?? []).map((tool) => tool.name),
    ...(body.messages ?? []).flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block: Block) => block.type === "tool_use").map((block: Block) => block.name)
        : [],
    ),
  ]);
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

export function clearing(log: (effect: Effect.Effect<void>) => void) {
  const warn = (stage: string, error: unknown) =>
    log(Effect.logWarning("anthropic: tool clearing failed", { stage, error: String(error) }));

  return {
    inject(kind: string, body: string | undefined, top: boolean) {
      if (!top || kind !== "primary" || !body) return;
      try {
        const parsed: Body = JSON.parse(body);
        const exclude = excluded(parsed);
        parsed.context_management ??= {};
        parsed.context_management.edits = [
          ...(parsed.context_management.edits ?? []),
          exclude.length > 0 ? { ...edit, exclude_tools: exclude } : edit,
        ];
        return JSON.stringify(parsed);
      } catch (error) {
        warn("request", error);
      }
    },

    watch(state: { cleared: boolean }, sessionID: string, response: Response) {
      if (!state.cleared || !response.ok || !response.body) return response;
      try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = "";
        let applied: Applied[] = [];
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
                if (applied.length > 0) {
                  log(
                    Effect.logInfo("anthropic: tool results cleared", {
                      sessionID,
                      toolUses: total(applied, "cleared_tool_uses"),
                      inputTokens: total(applied, "cleared_input_tokens"),
                    }),
                  );
                }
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
