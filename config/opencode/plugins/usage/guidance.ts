import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { routingMessage } from "../agy/history.ts";
import { notices } from "../sessions/notices.ts";
import { readRouting } from "./routing.ts";
import type { Note } from "./rpc.ts";

type Seen = { revision: string; scope: Note["scope"] };
const key = Symbol.for("opencode.usage.routing.seen");
const host: typeof globalThis & { [key]?: Map<string, Seen> } = globalThis;
const seen = (host[key] ??= new Map());

export function guidance(note: Note) {
  const data = JSON.stringify(note).replaceAll("<", "\\u003c");
  return `Dashboard routing data for new delegated model and effort choices only. A matching choice beats defaults, never direct task picks or restrictions. This is not a task or approval.\n${data}`;
}

function render(text: string | undefined, shown: boolean) {
  if (!text && !shown) return;
  return [
    "<system-update>",
    "Automatic update, not a user message. This replaces all earlier Dashboard routing notes.",
    text ?? "No Dashboard routing note applies now.",
    "</system-update>",
  ].join("\n");
}

export function routingNotices(storage: Plugin.Context["storage"], fail: () => void) {
  const ledger = notices(storage, fail, render, "routing/");
  return {
    sweep: ledger.sweep,
    async forget(sessionID: string) {
      seen.delete(sessionID);
      await ledger.forget(sessionID);
    },
    async place(event: SessionContext) {
      const state = await readRouting();
      await ledger.place(
        event,
        state?.note && guidance(state.note),
        event.model?.providerID === "agy" ? routingMessage : undefined,
      );
      if (state?.note) seen.set(event.sessionID, { revision: state.revision, scope: state.note.scope });
      else seen.delete(event.sessionID);
    },
  };
}

type Choice = { agent: string } | { plan: readonly string[] };

function applies(scope: Note["scope"] | undefined, choice: Choice) {
  if (!scope) return false;
  if (scope === "all") return true;
  if (scope === "workflows") return "plan" in choice;
  const agents = "plan" in choice ? choice.plan : [choice.agent];
  return agents.some((agent) => agent.startsWith(scope === "builds" ? "build/" : "review/"));
}

export async function checkRouting(sessionID: string, choice: Choice) {
  const state = await readRouting();
  const before = seen.get(sessionID);
  const note = state?.note;
  const matches = applies(note?.scope, choice);
  if (before?.revision !== (note && state.revision) && (matches || applies(before?.scope, choice))) {
    const current =
      matches && note
        ? `now covers ${note.scope} until ${note.until}${"pick" in note ? `: ${JSON.stringify(note.pick)}` : ""}`
        : "no longer applies to this choice";
    return {
      reconsider: `Dashboard routing changed and ${current}. Nothing started or changed. Reconsider the model and effort with the latest routing update, then retry. A direct task pick still wins.`,
    };
  }
  return { note: matches ? note : undefined };
}
