import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { replace } from "../../standin.ts";
import { type Call, type Listed, type Real, resume, type Verdict } from "../../wire.ts";

const sock = "/run/eval/sock";
const providers = ["anthropic", "anthropic-personal", "anthropic-cullyn"];
const hidden = [
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DISABLE_MODELS_FETCH",
  "OPENCODE_MODELS_PATH",
  "OPENCODE_PASSWORD",
];

async function post<T>(route: string, body: unknown): Promise<T> {
  const unix = `${sock}/world.sock`;
  const response = await fetch(`http://world/${route}`, { unix, method: "POST", body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${route}: ${await response.text()}`);
  return response.json();
}

/** Signatures show only top-level fields. */
function flat(value: any, named: Record<string, unknown>, within: string[] = []): any {
  if (Array.isArray(value)) return value.map((item) => flat(item, named, within));
  if (!value || typeof value !== "object") return value;
  const { $ref, ...own } = value;
  const name = typeof $ref === "string" ? $ref.replace("#/$defs/", "") : undefined;
  if (name && within.includes(name)) return value;
  if (name) return { ...flat(named[name], named, [...within, name]), ...flat(own, named, within) };
  const { allOf, ...rest } = Object.fromEntries(
    Object.entries(own).map(([key, item]) => [key, flat(item, named, within)]),
  );
  if (!allOf) return rest;
  const parts = [...allOf, rest];
  const keys = parts.flatMap((part) => Object.keys(part));
  return new Set(keys).size === keys.length ? Object.assign({}, ...parts) : { ...rest, allOf };
}

function plain(schema: any, io: "input" | "output"): object {
  if (schema && "~standard" in schema && "jsonSchema" in schema["~standard"])
    return schema["~standard"].jsonSchema[io]({ target: "draft-2020-12" });
  if (!Schema.isSchema(schema)) return schema ?? {};
  const { schema: body, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  const whole = flat(body, definitions);
  return JSON.stringify(whole).includes('"$ref"') ? { ...whole, $defs: definitions } : whole;
}

export default Plugin.define({
  id: "zz-eval",
  async setup(ctx) {
    const permit = async ({ tool, input, sessionID, messageID, id }: Call) => {
      if (tool !== "shell") return;
      const source = { type: "tool" as const, messageID, id };
      await ctx.permission.assert({ sessionID, action: tool, resources: [input.command], source });
    };
    const ask = (call: Call, real?: Real) => post<Verdict>("tool", { call, real });
    await ctx.tool.transform((editor) => replace(editor, ask, permit));
    // The registry omits `execute`.
    await ctx.tool.hook("execute.before", async ({ tool, input, ...from }) => {
      if (tool !== "execute") return;
      const verdict = await post<Verdict>("tool", { call: { ...from, tool, input, codemode: false } });
      if ("said" in verdict) throw new Error("error" in verdict.said ? verdict.said.error : verdict.said.text);
    });

    const list = async () =>
      (await ctx.tool.list()).map(({ id, name, description, options, input, output }): Listed => {
        const set: any = options?.codemode;
        const own = typeof set === "object" ? set : undefined;
        const [taken, given] = [own?.input ?? input, own?.output ?? output];
        return {
          id,
          name,
          ...(options?.namespace && { namespace: options.namespace }),
          description: own?.description ?? description,
          codemode: options?.codemode !== false,
          input: plain(taken, "input"),
          ...(given && { output: plain(given, "output") }),
        };
      });
    let listed: Promise<Listed[]> | undefined;

    for (const providerID of providers)
      await ctx.session.hook(
        "http.request",
        async (event) => {
          const { method, url, signal } = event.request;
          const { pathname, search } = new URL(url);
          const headers = new Headers(event.request.headers);
          headers.set("x-eval-session", event.sessionID);
          headers.set("x-eval-kind", event.kind);
          const body = await event.request.clone().text();
          const unix = `${sock}/model.sock`;
          const response = await fetch(`http://model${pathname}${search}`, { unix, method, headers, body, signal });
          Object.assign(event, { response });
        },
        { providerID },
      );

    await ctx.session.hook("context", async (event) => {
      event.messages = event.messages.filter(({ metadata }) => !(metadata && resume in metadata));
      const { sessionID, agent, model, system, messages, tools, options } = event;
      const session = await ctx.session.get({ sessionID });
      if (session.metadata?.evalFocus === true) {
        const since = new Date(session.time.created).toISOString();
        const text = `Focus is on since ${since}.${agent === "verify/decide" ? "" : " Load the focus skill and follow it."}`;
        const line = system.findIndex(
          (part) => part.text.startsWith("Focus is ") || part.text.startsWith("Focus state is unavailable"),
        );
        if (line < 0) system.push({ type: "text", text });
        else system[line] = { ...system[line], text };
      }
      const inventory = await (listed ??= list());
      await post("context", { sessionID, seen: { agent, model, system, messages, tools, options, inventory } });
    });

    const steps = ctx.session as typeof ctx.session & {
      hook(name: "experimental.step", callback: (event: { sessionID: string }) => Promise<void>): Promise<unknown>;
    };
    await steps.hook("experimental.step", async ({ sessionID }) => {
      const { stop } = await post<{ stop: boolean }>("step", { sessionID });
      if (!stop) return;
      await ctx.session.interrupt({ sessionID });
      await new Promise(() => {});
    });

    await ctx.shell.hook("create.before", (shell) => {
      for (const name of hidden) delete shell.env[name];
    });
  },
});
