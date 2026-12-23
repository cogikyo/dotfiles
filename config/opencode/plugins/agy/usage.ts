import type { LanguageModelV3Usage } from "@ai-sdk/provider";
import type { TokenUsage } from "@opencode/schema/token-usage";
import { Option, Schema } from "effect";
import { join } from "node:path";
import { profile } from "./cli.ts";
import { add, type Usage } from "./session.ts";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const response = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("PLANNER_RESPONSE"),
      input_tokens: count,
      cache_read_tokens: count,
      output_tokens: count,
    }),
  ),
);

export class Meter {
  private readonly file: string;
  private offset: number;
  private last?: Usage;
  private sent?: Usage;

  constructor(session: string) {
    this.file = join(profile, "antigravity-cli", "brain", session, ".system_generated", "logs", "transcript.jsonl");
    this.offset = Bun.file(this.file).size;
  }

  private async appended() {
    const data = await Bun.file(this.file)
      .slice(this.offset)
      .text()
      .catch(() => "");
    const complete = data.slice(0, data.lastIndexOf("\n") + 1);
    this.offset += Buffer.byteLength(complete);
    let fresh: Usage | undefined;
    for (const line of complete.split("\n")) {
      const row = Option.getOrUndefined(response(line));
      if (!row || row.input_tokens + row.cache_read_tokens === 0) continue;
      this.last = {
        inputTokens: row.input_tokens,
        cachedReadTokens: row.cache_read_tokens,
        outputTokens: row.output_tokens,
      };
      fresh = add(fresh, this.last);
    }
    return fresh;
  }

  async report(used: number | undefined, total?: Usage) {
    const fresh = await this.appended();
    let step = this.last && size(this.last) === used ? this.last : undefined;
    let bill = fresh;
    if (total) {
      bill = remainder(total, this.sent) ?? fresh;
      if (size(total) === used) step = total;
      else if (!step && bill && size(bill) === used) step = bill;
    } else {
      if (!fresh || !step) return { usage: context(step, used) };
      this.sent = add(this.sent, fresh);
    }
    return { usage: context(step ?? total, used), providerMetadata: { agy: { usage: native(bill, total) } } };
  }
}

function native(prompt: Usage | undefined, total: Usage | undefined) {
  const reasoning = total?.thoughtTokens ?? 0;
  return {
    ...(prompt && {
      input: prompt.inputTokens,
      cache: { read: prompt.cachedReadTokens ?? 0, write: prompt.cachedWriteTokens ?? 0 },
    }),
    ...(total && { output: total.outputTokens - reasoning, reasoning }),
  } satisfies Partial<TokenUsage.Info>;
}

function remainder(total: Usage, sent: Usage | undefined): Usage | undefined {
  if (!sent) return total;
  const inputTokens = total.inputTokens - sent.inputTokens;
  const cachedReadTokens = (total.cachedReadTokens ?? 0) - (sent.cachedReadTokens ?? 0);
  const outputTokens = total.outputTokens - sent.outputTokens;
  if (inputTokens < 0 || cachedReadTokens < 0 || outputTokens < 0) return undefined;
  return { inputTokens, cachedReadTokens, outputTokens, cachedWriteTokens: total.cachedWriteTokens };
}

function size(counts: Usage) {
  return counts.inputTokens + (counts.cachedReadTokens ?? 0) + counts.outputTokens;
}

function context(counts: Usage | undefined, used: number | undefined): LanguageModelV3Usage {
  if (!counts)
    return {
      inputTokens: { total: used, noCache: used, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    };
  const output = used === undefined ? counts.outputTokens : Math.min(counts.outputTokens, used - 1);
  const text = Math.min(counts.outputTokens - (counts.thoughtTokens ?? 0), output);
  const cached = counts.cachedReadTokens ?? 0;
  const prompt = counts.inputTokens + cached;
  const input = used === undefined ? prompt : used - output;
  const known = prompt === input || cached === 0;
  return {
    inputTokens: {
      total: input,
      noCache: known ? input - cached : input,
      cacheRead: known ? cached : undefined,
      cacheWrite: 0,
    },
    outputTokens: { total: output, text, reasoning: output - text },
  };
}
