import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import type { Plugin } from "@opencode/plugin";
import type { TokenUsage } from "@opencode/schema/token-usage";
import { temp } from "../guard/paths.ts";
import type { Listed } from "./bridge.ts";
import type { Owner } from "./gate.ts";
import { budget, plan, type Plan } from "./history.ts";
import { failure, type Result, type Usage } from "./session.ts";
import { late, reply, spill } from "./tools.ts";
import type { Transcript } from "./transcript.ts";
import { Turn, waiting, type Opening } from "./turn.ts";

export type Setup = {
  command: string;
  permission: Plugin.Context["permission"];
  locate: (owner: string | undefined, agent: string | undefined) => Promise<Owner>;
  catalog: (owner: Owner, offered: ReadonlySet<string>, described: ReadonlyMap<string, string>) => Promise<Listed[]>;
  step: (session: string, signal: AbortSignal) => Promise<string | undefined>;
  seen: Map<string, number>;
  finish: Opening["finish"];
  interrupt: Opening["interrupt"];
};

const stops: Record<string, LanguageModelV3FinishReason["unified"]> = {
  end_turn: "stop",
  max_tokens: "length",
  max_turn_requests: "length",
  cancelled: "other",
};

export class Agy implements LanguageModelV3 {
  readonly specificationVersion = "v3";
  readonly provider = "agy";
  readonly supportedUrls = {};

  constructor(
    readonly modelId: string,
    readonly setup: Setup,
  ) {}

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const owner = options.headers?.["x-opencode-session-id"];
    const primary = options.headers?.["x-opencode-kind"] === "primary";
    const effort = options.providerOptions?.agy?.effort;
    const conversation = plan(options.prompt, owner);
    const offered = new Set(options.tools?.map((tool) => tool.name));
    const described = new Map(
      options.tools?.flatMap((tool) =>
        tool.type === "function" && tool.description ? [[tool.name, tool.description] as const] : [],
      ),
    );
    const located = await this.setup.locate(owner, options.headers?.["x-opencode-agent"]);
    const lane = primary ? located.session : undefined;
    const ended = new AbortController();
    const message = lane ? this.setup.step(lane, ended.signal) : undefined;
    let turn: Turn | undefined;
    let cancelled = false;
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: async (controller) => {
        const emit = (part: LanguageModelV3StreamPart) => {
          if (!cancelled) controller.enqueue(part);
        };
        emit({ type: "stream-start", warnings: [] });
        try {
          const dir = (id: string) => path.join(temp, "output", located.session ?? id);
          const parked = await waiting(lane, conversation);
          turn = parked?.turn;
          parked?.turn.attach(emit, conversation.meta(parked.turn.session.id), message);
          if (
            parked &&
            !parked.turn.resume(await reply(parked.returned, conversation.next, dir(parked.turn.session.id)))
          ) {
            await parked.turn.cancel();
            turn = undefined;
          }
          if (cancelled) return;
          if (!turn) {
            const tools = () => this.setup.catalog(located, offered, described);
            const opened = await this.open(conversation, located, lane, tools);
            turn = opened;
            opened.attach(emit, conversation.meta(opened.session.id), message);
            await opened.session.configure(this.modelId, typeof effort === "string" ? effort : undefined);
            const blocks = await prompt(opened, conversation, dir(opened.session.id));
            if (cancelled) {
              await opened.kill();
              return;
            }
            opened.begin(blocks, (users) => this.setup.seen.set(opened.session.id, users));
          }
          const current = turn;
          const result = await current.next();
          if (cancelled) return;
          emit(result ? await this.end(current, result) : park(current));
          controller.close();
        } catch (error) {
          await turn?.cancel();
          if (!cancelled) controller.error(error);
        } finally {
          ended.abort();
        }
      },
      cancel: async () => {
        cancelled = true;
        ended.abort();
        await turn?.cancel();
      },
    });
    return { stream };
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options);
    const content: LanguageModelV3Content[] = [];
    let finish: Extract<LanguageModelV3StreamPart, { type: "finish" }> | undefined;
    for await (const part of stream) {
      if (part.type === "text-delta" || part.type === "reasoning-delta") {
        const kind = part.type === "text-delta" ? "text" : "reasoning";
        const last = content.at(-1);
        if (last?.type === kind) last.text += part.delta;
        else content.push({ type: kind, text: part.delta });
      }
      if (part.type === "tool-call" || part.type === "tool-result") content.push(part);
      if (part.type === "finish") finish = part;
    }
    if (!finish) throw new Error("agy agent stream ended without a finish");
    const { finishReason, usage, providerMetadata } = finish;
    return { content, finishReason, usage, providerMetadata, warnings: [] };
  }

  private open(conversation: Plan, owner: Owner, lane: string | undefined, tools: () => Promise<Listed[]>) {
    const known = conversation.known;
    const resume = known && (this.setup.seen.get(known.session) ?? 0) <= known.users ? known.session : undefined;
    return Turn.open(
      {
        command: this.setup.command,
        owner,
        system: conversation.system,
        resume,
        permission: this.setup.permission,
        tools,
        finish: this.setup.finish,
        interrupt: this.setup.interrupt,
      },
      lane,
    );
  }

  private async end(turn: Turn, result: Result): Promise<LanguageModelV3StreamPart> {
    await turn.close();
    turn.transcript.end();
    const declined = turn.gate.declined;
    if (!declined) this.check(result, turn.transcript, turn.session.tier);
    const usage = result.usage && tokens(result.usage);
    return {
      type: "finish",
      finishReason: declined
        ? { unified: "stop", raw: "declined" }
        : { unified: stops[result.stopReason] ?? "other", raw: result.stopReason },
      usage: context(usage, turn.transcript.used),
      providerMetadata: usage && { agy: { usage } },
    };
  }

  private check(result: Result, transcript: Transcript, tier: string) {
    if (result.stopReason === "refusal")
      throw failure(
        "insufficient_quota",
        `agy agent stopped ${this.modelId} with reason "refusal", its signal for an exhausted ${tier || "Google AI"} quota`,
      );
    if (transcript.text.trim()) return;
    const notice = transcript.notices.at(-1);
    if (notice)
      throw failure(
        notice.includes("RESOURCE_EXHAUSTED") ? "insufficient_quota" : "invalid_request",
        `agy agent gave up on ${this.modelId}: ${notice}`,
      );
    throw failure(
      "invalid_request",
      `agy agent ended its turn on ${this.modelId} without a reply (stop reason "${result.stopReason}", ${transcript.calls} tool calls)`,
    );
  }
}

function park(turn: Turn): LanguageModelV3StreamPart {
  if (!turn.park()) throw new Error("agy agent called an OpenCode tool outside a session step");
  return {
    type: "finish",
    finishReason: { unified: "tool-calls", raw: "tool_use" },
    usage: context(undefined, turn.transcript.used),
  };
}

async function prompt(turn: Turn, conversation: Plan, dir: string) {
  const blocks = turn.session.resumed
    ? [...(await late(conversation.results, dir)), ...conversation.next]
    : conversation.full;
  return spill(blocks, path.join(dir, `prompt-${randomUUID()}.txt`), budget, "prompt");
}

function tokens(counts: Usage) {
  const reasoning = counts.thoughtTokens ?? 0;
  return {
    input: counts.inputTokens,
    output: counts.outputTokens - reasoning,
    reasoning,
    cache: { read: counts.cachedReadTokens ?? 0, write: counts.cachedWriteTokens ?? 0 },
  } satisfies TokenUsage.Info;
}

function context(counts: TokenUsage.Info | undefined, used: number | undefined): LanguageModelV3Usage {
  if (!counts)
    return {
      inputTokens: { total: used, noCache: used, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    };
  const total = counts.output + counts.reasoning;
  // The host sums input + output for context and skips zero input.
  const output = used === undefined ? total : Math.min(total, used - 1);
  const text = Math.min(counts.output, output);
  const input = used === undefined ? counts.input + counts.cache.read : used - output;
  const cached = Math.min(counts.cache.read, input);
  return {
    inputTokens: { total: input, noCache: input - cached, cacheRead: cached, cacheWrite: 0 },
    outputTokens: { total: output, text, reasoning: output - text },
  };
}
