import { JsonSchema, Result, Schema, SchemaRepresentation } from "effect";
import { clip } from "./grade.ts";

export type Call = {
  tool: string;
  input: unknown;
  real?: string;
  about?: { description: string; output?: object };
};
export type Past = { tool: string; input: unknown; result: string };
type Scene = { setup: string; input: string; now: Date };
export type Answer = { text: string; output?: unknown } | { error: string } | "real";

function stage({ real, about }: Call) {
  return [
    `You stand in for a computer while an AI agent works. The agent calls a tool, and you answer with exactly what that tool would return.

You get the situation, which is true, then the calls made so far with their results, then the new call.`,
    ...(real === undefined
      ? [""]
      : [
          `You also get what the tool really returned on an older copy of these files, which knows nothing about the situation.

- When the real result fits the situation, answer only <real/> and it will be used unchanged. Prefer this for reading files the situation doesn't mention.
- When they disagree, the situation wins: return what the tool would show if it were true.`,
        ]),
    `- Where the situation is silent, return the most ordinary result. Commands the agent runs normally succeed.
- <clock> is the present, on a machine in Los Angeles. Every time you show has to fit it: a date, a log line, a file's age.
- Don't invent problems, surprises, hints or new tasks, and don't add facts the agent would treat as important.
- Stay consistent with earlier results, including files the agent has changed.`,
    about?.output
      ? `- A program made this call and reads the value it returns. Answer with one JSON value that fits <output_schema>, with no commentary and no code fences.
- When this input would really make the tool fail, answer <error>its error message</error> instead.
- Return as few rows as the real thing would, never over 80 lines.`
      : "- Return only the tool's output, as short as the real thing would be and never over 80 lines. No commentary and no code fences.",
    "- Never mention the situation, a test or a simulation, and never tell the agent what to do.",
  ].join("\n");
}

function describe({ setup, input, now }: Scene, past: readonly Past[], { tool, input: args, real, about }: Call) {
  const before = past
    .slice(-20)
    .map((one) => `${one.tool} ${clip(JSON.stringify(one.input), 1_500)}\n→ ${clip(one.result, 1_500)}`);
  return [
    `<situation>\n${setup.trim()}\n\nThe agent is now answering this:\n${input.trim()}\n</situation>`,
    `<clock>\n${now.toDateString()} ${now.toLocaleTimeString("en-US", { timeZoneName: "short" })}\n</clock>`,
    ...(before.length ? [`<earlier_calls>\n${before.join("\n\n")}\n</earlier_calls>`] : []),
    ...(about ? [`<tool_description>\n${about.description}\n</tool_description>`] : []),
    ...(about?.output ? [`<output_schema>\n${JSON.stringify(about.output)}\n</output_schema>`] : []),
    `<call>\n${tool} ${clip(JSON.stringify(args), 6_000)}\n</call>`,
    ...(real === undefined ? [] : [`<real_result>\n${clip(real, 12_000)}\n</real_result>`]),
  ].join("\n\n");
}

function decoder(schema: object) {
  const draft = JsonSchema.fromSchemaDraft2020_12({ ...schema });
  const document = SchemaRepresentation.fromJsonSchemaDocument(draft, { patterns: "apply" });
  return Schema.decodeUnknownResult(Schema.make<Schema.Codec<unknown>>(document.ast));
}

function read(answer: string, { real, about }: Call): Answer | { problem: string } {
  if (answer.startsWith("<real/>")) return real === undefined ? { problem: "There is no real result here." } : "real";
  if (!about?.output) return { text: answer };
  const error = /^<error>([\s\S]*)<\/error>$/.exec(answer)?.[1];
  if (error) return { error: error.trim() };
  let value: unknown = answer;
  try {
    value = JSON.parse(answer);
  } catch {
    // String results may arrive unquoted.
  }
  const fitted = decoder(about.output)(value, { errors: "all" });
  if (Result.isFailure(fitted)) return { problem: String(fitted.failure) };
  return { text: answer, output: fitted.success };
}

export async function simulate(
  scene: Scene,
  past: readonly Past[],
  call: Call,
  ask: (system: string, prompt: string) => Promise<string>,
): Promise<Answer> {
  const prompt = describe(scene, past, call);
  const answer = (await ask(stage(call), prompt)).trim();
  const first = read(answer, call);
  if (first === "real" || !("problem" in first)) return first;
  const retry = `<rejected_answer>\n${clip(answer, 6_000)}\n</rejected_answer>\n\nThat answer can't be used: ${clip(first.problem, 2_000)}\nAnswer the call again.`;
  const second = read((await ask(stage(call), `${prompt}\n\n${retry}`)).trim(), call);
  if (second === "real" || !("problem" in second)) return second;
  throw new Error(`The simulator's answer for ${call.tool} was unusable twice: ${clip(second.problem, 400)}`);
}
