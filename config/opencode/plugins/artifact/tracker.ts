import type { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { exempt, phrase } from "./nudge.ts";
import { opening, ticket } from "./targets.ts";

export const NUDGE = "nudge/";

export type HookMessage = {
  readonly id?: string;
  readonly role: string;
  readonly content: readonly unknown[];
};

const anchored = Schema.is(Schema.Struct({ anchorID: Schema.String, text: Schema.String }));

async function candidate(ctx: Plugin.Context, sessionID: string, anchorID: string, title?: string) {
  const [first] = await ctx.session.context({ sessionID });
  if (first?.type !== "user" || first.id !== anchorID) return;
  return opening(first.text, title ?? "");
}

export async function remind<M extends HookMessage>(
  ctx: Plugin.Context,
  sessionID: string,
  messages: M[],
  record: (name: string) => Promise<{ readonly links: readonly string[] } | undefined>,
) {
  const head = messages[0];
  if (head?.role !== "user" || !head.id) return messages;
  const key = NUDGE + sessionID;
  const saved = await ctx.storage.get(key);
  const replay = anchored(saved) && saved.anchorID === head.id;
  if (!replay && (saved !== undefined || messages.length !== 1)) return messages;
  const session = await ctx.session.get({ sessionID });
  if (exempt(session)) return messages;
  let text;
  if (replay) {
    text = saved.text;
  } else {
    const target = await candidate(ctx, sessionID, head.id, session.title);
    if (!target) return messages;
    const existing = target.name && (await record(target.name));
    if (existing && ticket(existing.links[0])?.key !== target.key) return messages;
    text = phrase(target);
    await ctx.storage.set(key, { anchorID: head.id, text });
  }
  return [{ ...head, content: [...head.content, { type: "text", text }] }, ...messages.slice(1)];
}

export function watch(ctx: Plugin.Context, fail: (what: string, error: unknown) => void) {
  const controller = new AbortController();
  const loop = async () => {
    for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
      await ctx.storage.remove(NUDGE + event.data.sessionID).catch((error: unknown) => fail("delete nudge", error));
    }
  };
  loop().catch((error: unknown) => {
    if (!controller.signal.aborted) fail("event stream", error);
  });
  return () => controller.abort();
}
