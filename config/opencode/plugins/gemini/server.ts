import { Plugin, Provider } from "@opencode/plugin";
import { binary } from "./agy.ts";
import { holds, type Owner } from "./gate.ts";
import { flatten, hosted } from "./history.ts";
import { Gemini } from "./model.ts";
import { catalog } from "./tools.ts";

const id = Provider.ID.make("gemini");

export default Plugin.define({
  id,
  async setup(ctx) {
    const seen = new Map<string, number>();
    const locate = async (owner: string | undefined, agent: string | undefined): Promise<Owner> => {
      const session =
        owner === undefined ? undefined : await ctx.session.get({ sessionID: owner }).catch(() => undefined);
      return { session: session && owner, agent, directory: session?.location.directory ?? ctx.location.directory };
    };
    await ctx.session.hook(
      "model.request",
      (event) => {
        event.headers["x-opencode-agent"] = event.agent;
      },
      { providerID: id },
    );
    await Promise.all(
      (["context", "compaction", "generate"] as const).map((kind) =>
        ctx.session.hook(kind, async (event) => {
          if (event.model.providerID === id || !event.messages.some(hosted)) return;
          const stored = await ctx.session.context({ sessionID: event.sessionID });
          const gemini = new Set(
            stored.flatMap((message) =>
              message.type === "assistant" && message.model.providerID === id ? [message.id] : [],
            ),
          );
          event.messages = flatten(event.messages, gemini);
        }),
      ),
    );
    await ctx.permission.hook("evaluate", (event) => {
      const reason = event.source && holds.get(`${event.sessionID} ${event.source.messageID} ${event.source.id}`);
      if (event.action !== "shell" || !reason || event.effect !== "allow") return;
      event.effect = "ask";
      event.message = reason;
    });
    await ctx.provider.transform((editor) =>
      editor.add({
        info: { id, name: "Gemini", activation: "auto", package: "aisdk:@cogikyo/gemini" },
        models: [],
      }),
    );
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        const command = typeof event.options.command === "string" ? event.options.command : binary;
        event.sdk = {
          languageModel: (model: string) =>
            new Gemini(model, {
              command,
              permission: ctx.permission,
              locate,
              catalog: (owner, offered) => catalog(ctx, owner, offered),
              seen,
            }),
        };
      },
      { providerID: id },
    );
  },
});
