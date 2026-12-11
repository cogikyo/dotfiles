import { Plugin } from "@opencode/plugin";
import { Effect, Fiber, Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { api, Files } from "./rpc.ts";
import { block, isCollab, loaded, slot } from "./rules.ts";

const SENT = "sent/";
const valid = Schema.is(Files);
const claude = new Set<string>(Object.values(claudeAccounts).map((account) => account.id));

export default Plugin.define({
  id: "collab",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("collab: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);

    const read = async (sessionID: string) => {
      const value = await ctx.storage.get(SENT + sessionID);
      return valid(value) ? value : undefined;
    };

    const record = async (sessionID: string, agent: string, files: readonly string[]) => {
      const was = await read(sessionID);
      if (was ? was.join("\n") === files.join("\n") : files.length === 0 && !isCollab(agent)) return;
      await ctx.storage.set(SENT + sessionID, [...files]);
      await rpc.events.emit("changed", { sessionID });
    };

    const rpc = await ctx.rpc.register(api, {
      state: async ({ sessionID }) => {
        const files = await read(sessionID);
        return files ? { files } : {};
      },
      sent: async ({ sessionID, agent, files }) => {
        await record(sessionID, agent, files);
        return {};
      },
    });

    await ctx.session.hook("context", async (event) => {
      const rules = loaded(event.agent, event.model.id);
      const relayed = claude.has(event.model.providerID);
      const text = block(rules) ?? (relayed && isCollab(event.agent) ? slot : undefined);
      if (text) event.system.push({ type: "text", text });
      if (relayed) return;
      await record(
        event.sessionID,
        event.agent,
        rules.map((rule) => rule.label),
      ).catch((error: unknown) => log(Effect.logWarning("collab: record failed", { error: String(error) })));
    });
  },
});
