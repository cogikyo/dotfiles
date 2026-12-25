import { rmSync } from "node:fs";
import type { Call, Listed, Said, Verdict } from "../wire.ts";

const home = "/tmp/opencode/agent-evals/lab";
const agent = "trial";
const payers = new Set(["anthropic-personal", "anthropic-cullyn"]);

type Definition = { description: string; input: unknown };
type Script = { system: string[]; tools: Record<string, Definition>; opening: unknown[]; steps: number };
type Session = { id: string; parent: string; title: string; model: unknown };
type Play = Session & { script: Script; limit: number; listed: Listed[] };
type Live = Script & { calls: number; over: AbortController };
type Ask = { session: string; system: string; prompt: string };

const text = (words: string) => ({ type: "text", text: words });

export default {
  id: agent,
  async setup(ctx: any) {
    if (ctx.location.directory !== home) throw new Error(`The eval plugin only runs in ${home}`);
    const plays = new Map<string, Live>();
    const asks = new Map<string, Ask>();
    let listed: Listed[] = [];

    const halt = async (sessionID: string) => {
      await ctx.session.interrupt({ sessionID });
      plays.get(sessionID)?.over.abort();
    };

    const stop = async (sessionID: string) => {
      await halt(sessionID);
      return new Promise<never>(() => {});
    };

    const ask = async (call: Call): Promise<Said | undefined> => {
      const response = await fetch("http://runner/tool", {
        unix: `${home}/runner.sock`,
        method: "POST",
        body: JSON.stringify(call),
        timeout: false,
      }).catch(() => undefined);
      const verdict: Verdict | undefined = response?.ok ? await response.json() : undefined;
      if (verdict) return "said" in verdict ? verdict.said : undefined;
      return stop(call.sessionID);
    };

    await ctx.tool.transform((editor: any) => {
      for (const { id } of editor.list()) editor.remove(id);
      for (const { id, name, namespace, description, codemode, input, output } of listed)
        editor.add({
          name,
          description,
          // Let the copy report its own input errors on direct calls.
          input: codemode ? input : {},
          ...(codemode && output && { output }),
          options: { permission: agent, codemode, ...(namespace && { namespace }) },
          execute: async (args: unknown, context: any) => {
            const { sessionID, messageID, id: callID, codemode: nested = false } = context;
            const said = await ask({ sessionID, messageID, id: callID, tool: id, input: args, codemode: nested });
            if (!said) throw new Error(`${id} has no stand-in`);
            if ("error" in said) throw new Error(said.error);
            const { text: content, output: value = content, metadata } = said;
            return { content, ...(codemode && output && { output: value }), ...(metadata && { metadata }) };
          },
        });
    });

    await ctx.tool.hook("execute.before", async ({ tool, input, sessionID, messageID, id }: any) => {
      if (tool !== "execute" || !plays.has(sessionID)) return;
      const said = await ask({ sessionID, messageID, id, tool, input, codemode: false });
      if (said && "error" in said) throw new Error(said.error);
    });

    let granting: Promise<void> | undefined;
    // Grant after config loads or the host hides even the `subagent` stand-in.
    const grant = async () => {
      const { permissions } = (await ctx.agent.list()).data.find(({ id }: any) => id === agent);
      const last = permissions.findLast(({ action }: any) => action === "subagent" || action === "*");
      if (last.effect === "allow") return;
      await ctx.agent.transform((editor: any) =>
        editor.update(agent, (trial: any) => {
          trial.permissions.push({ action: "subagent", resource: "*", effect: "allow" });
        }),
      );
    };

    await ctx.session.hook("context", async (event: any) => {
      if (event.agent !== agent) return;
      const play = plays.get(event.sessionID);
      if (!play || ++play.calls > play.steps) return stop(event.sessionID);
      event.system = play.system.map(text);
      event.tools = play.tools;
      const played = event.messages.filter(({ role }: any) => role === "assistant" || role === "tool");
      event.messages = [...play.opening, ...played];
    });

    await ctx.session.hook("generate", (event: any) => {
      if (event.agent !== agent) return;
      const last = event.messages.at(-1)?.content;
      const key = typeof last === "string" ? last : last?.find((part: any) => part.type === "text")?.text;
      const question = asks.get(key);
      if (!question) throw new Error("The eval runner has no question for this request");
      event.system = [text(question.system)];
      event.tools = {};
      event.messages = [{ role: "user", content: [text(question.prompt)] }];
    });

    // Handle rate limits here or `anthropic` may switch the child to Trend's account.
    const caps: Map<string, number> | undefined = (globalThis as any)[Symbol.for("opencode.anthropic.caps")];
    if (!caps) throw new Error("`anthropic` has to load first and share which accounts are capped");
    const spent = new Set<string>();
    await ctx.session.hook("http.request", async (event: any) => {
      const { sessionID, request } = event;
      const { providerID } = event.model;
      const { signal } = request;
      const refuse = () => void (event.response = new Response(null, { status: 402 }));
      const out = () => {
        // A recently lifted cap may already have rerouted this request.
        if ((caps.get(providerID) ?? 0) > Date.now() - 10 * 60_000) spent.add(sessionID);
        return spent.has(sessionID);
      };
      if (!payers.has(providerID) || !request.headers.has("authorization") || out()) return refuse();
      // `anthropic` reads the signal again on each retry.
      Object.defineProperty(request, "signal", { get: () => (out() ? AbortSignal.abort() : signal) });
      const over = plays.get(sessionID)?.over.signal;
      const response = await fetch(request, { signal: over ? AbortSignal.any([signal, over]) : signal });
      const { status, headers, body } = response;
      if (status !== 429) event.response = response;
      else if (
        headers.get("anthropic-ratelimit-unified-status") === "rejected" ||
        Number(headers.get("retry-after")) > 30
      ) {
        spent.add(sessionID);
        refuse();
      } else event.response = new Response(body, { status: 529, headers });
    });

    let offered = "";
    let loading = false;
    let playing = 0;
    const waiting = new Set<{ key: string; tools: Listed[]; resolve: () => void; reject: (error: unknown) => void }>();

    /** Concurrent plays share one Code Mode tool list per folder. */
    const admit = async () => {
      if (loading) return;
      for (const next of waiting) {
        if (next.key !== offered) {
          if (playing) return;
          loading = true;
          listed = next.tools;
          try {
            await ctx.tool.reload();
            offered = next.key;
          } catch (error) {
            offered = "";
            waiting.delete(next);
            next.reject(error);
            continue;
          } finally {
            loading = false;
          }
        }
        if (!waiting.delete(next)) continue;
        playing++;
        next.resolve();
      }
    };

    const enter = async (tools: Listed[], signal: AbortSignal) => {
      signal.throwIfAborted();
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const next = { key: JSON.stringify(tools), tools, resolve, reject };
      const cancel = () => {
        if (!waiting.delete(next)) return;
        reject(signal.reason);
        void admit();
      };
      waiting.add(next);
      signal.addEventListener("abort", cancel);
      void admit();
      try {
        await promise;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    };

    const open = async ({ id, parent, title, model }: Session, purpose: "play" | "ask") => {
      // Code Mode children finish without waking the host.
      const codemodeAgent = { childID: id, kind: "agent", structured: false };
      const metadata = { pinned: true, codemodeAgent, eval: purpose };
      await ctx.session.create({ id, parentID: parent, title, agent, model, metadata });
      return { id };
    };

    const routes: Record<string, (body: any, signal: AbortSignal) => Promise<unknown>> = {
      "/open": (session: Session) => open(session, "ask"),
      async "/play"({ script, limit, listed: own, ...session }: Play, signal) {
        const { id } = session;
        await enter(own, signal);
        const play: Live = { ...script, calls: 0, over: new AbortController() };
        const end = () => void halt(id).catch(() => {});
        let late = false;
        let clock: Timer | undefined;
        try {
          signal.throwIfAborted();
          await (granting ??= grant().finally(() => (granting = undefined)));
          await open(session, "play");
          const started = Date.now();
          plays.set(id, play);
          signal.addEventListener("abort", end);
          clock = setTimeout(() => {
            late = true;
            end();
          }, limit);
          if (!signal.aborted) await ctx.session.prompt({ sessionID: id, text: "Begin." });
          await ctx.session.wait({ sessionID: id });
          const messages = await ctx.session.context({ sessionID: id });
          return { started, late, calls: play.calls, messages, spent: spent.has(id) };
        } finally {
          clearTimeout(clock);
          signal.removeEventListener("abort", end);
          plays.delete(id);
          spent.delete(id);
          if (--playing === 0) void admit();
        }
      },
      async "/ask"(question: Ask, signal) {
        const key = crypto.randomUUID();
        asks.set(key, question);
        try {
          return await ctx.session.generate({ sessionID: question.session, prompt: key }, { signal });
        } catch (error) {
          if (spent.has(question.session)) return { spent: true };
          throw error;
        } finally {
          asks.delete(key);
        }
      },
    };

    let stopping: string | undefined;
    await ctx.session.hook("model.request", ({ sessionID }: any) => {
      if (sessionID === stopping) return stop(sessionID);
    });

    const wasPlay = async (id: string, metadata: any) => {
      const worker = metadata?.codemodeAgent;
      if (metadata?.pinned !== true || worker?.childID !== id || worker.structured !== false || worker.closed !== true)
        return false;
      if (metadata.eval !== undefined) return metadata.eval === "play";
      const history = await ctx.session.context({ sessionID: id });
      const inputs = history.filter(({ type }: any) => type === "user");
      return inputs.length === 1 && inputs[0].text === "Begin.";
    };

    const recover = async ({ id, location, parentID, fork, agent: own, metadata, time }: any) => {
      if (location.directory !== home || !parentID || fork || own !== agent || plays.has(id)) return;
      if (time.busy === undefined || time.idle >= time.busy || !(await wasPlay(id, metadata))) return;
      stopping = id;
      try {
        await ctx.session.synthetic({ sessionID: id, text: "Stop." });
        await ctx.session.wait({ sessionID: id });
      } finally {
        stopping = undefined;
      }
    };

    /** Interrupted plays can stay busy after a restart until another turn runs. */
    const sweep = async () => {
      let cursor: string | undefined;
      do {
        const page = await ctx.session.list({ directory: home, limit: 200, cursor });
        for (const session of page.data)
          await recover(session).catch((error) => console.error("Could not stop eval play", session.id, error));
        cursor = page.cursor.next;
      } while (cursor);
    };
    const sweeping = setTimeout(() => void sweep().catch(console.error), 1000);

    const socket = `${home}/lab.sock`;
    rmSync(socket, { force: true });
    const server = Bun.serve({
      unix: socket,
      async fetch(request) {
        const route = routes[new URL(request.url).pathname];
        if (!route) return new Response("Unknown route", { status: 404 });
        try {
          return Response.json(await route(await request.json(), request.signal));
        } catch (error) {
          return new Response(error instanceof Error ? (error.stack ?? error.message) : JSON.stringify(error), {
            status: 500,
          });
        }
      },
    });
    return () => {
      clearTimeout(sweeping);
      void server.stop(true);
      rmSync(socket, { force: true });
    };
  },
};
