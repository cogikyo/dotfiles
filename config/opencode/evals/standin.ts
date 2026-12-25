import { type Call, type Real, type Said, type Verdict, words } from "./wire.ts";

type Result = { content?: unknown; output?: unknown; metadata?: Record<string, unknown> };
type Context = { sessionID: string; messageID: string; id: string; codemode?: boolean };
type Draft = {
  output?: unknown;
  options?: object;
  execute: (input: any, context: any) => Promise<any>;
};
type Editor = {
  list(): readonly (Draft & { readonly id: string })[];
  update(id: string, update: (tool: any) => void): void;
};
export type Ask = (call: Call, real?: Real) => Promise<Verdict>;
type Permit = (call: Call) => Promise<void>;

/** Direct calls show the model the text, so only the schema needs this value. */
function fitted(tool: string, text: string) {
  if (tool === "shell") return { exitCode: 0, truncated: false, wallTimeSeconds: 0, output: text };
  if (tool === "read") return { type: "text", offset: 1, content: text };
  if (tool === "webfetch") return { contentType: "text/plain", output: text };
  if (tool === "grep" || tool === "glob" || tool === "websearch") return [];
  if (tool === "patch") return {};
  return text;
}

function say(tool: Draft & { readonly id: string }, said: Said, real?: Result) {
  if ("error" in said) throw new Error(said.error);
  const { text, output = real?.output ?? fitted(tool.id, text), metadata = real?.metadata } = said;
  return { content: text, ...(tool.output !== undefined && { output }), ...(metadata && { metadata }) };
}

export function replace(editor: Editor, ask: Ask, permit: Permit) {
  for (const tool of editor.list()) {
    const run = tool.execute;
    const execute = async (input: unknown, context: Context) => {
      const { sessionID, messageID, id, codemode = false } = context;
      const call: Call = { sessionID, messageID, id, tool: tool.id, input, codemode };
      const first = await ask(call);
      if ("said" in first) {
        await permit(call);
        return say(tool, first.said);
      }
      const done: { result: Result } | { error: unknown } = await run(input, context).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      const failed = "error" in done;
      const text = failed
        ? done.error instanceof Error
          ? done.error.message
          : String(done.error)
        : words(done.result.content) || JSON.stringify(done.result.output);
      const second = await ask(call, { text, failed, ...(!failed && { output: done.result.output }) });
      if ("said" in second) return say(tool, second.said, failed ? undefined : done.result);
      if (failed) throw done.error;
      return done.result;
    };
    editor.update(tool.id, (draft: Draft) => {
      draft.execute = execute;
    });
  }
}
