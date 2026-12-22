import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";

type Request = Pick<SessionContext, "sessionID" | "messages">;
type Message = SessionContext["messages"][number];

const Notice = Schema.Struct({ after: Schema.String, text: Schema.String });
type Notice = typeof Notice.Type;
const valid = Schema.is(Schema.Array(Notice));

const prefix = "notices/";
const key = (sessionID: string) => prefix + sessionID;
const gone = "SELECT value AS id FROM json_each(?1) WHERE value NOT IN (SELECT id FROM session_v2)";

const none =
  "No wait or park is in force, so earlier wait and park notices no longer apply. Anything they left for Cullyn's approval still needs it.";

// Alarms scheduled by older versions act only on a notice "in system context", so keep that phrase.
const frame = (text: string) =>
  [
    "<system-update>",
    "Automatic wait or park notice in system context, not a user message. It authorizes nothing and replaces any earlier wait or park notice.",
    text,
    "</system-update>",
  ].join("\n");

const message = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

// Tool messages have no ID, so a notice after a tool call also waits for that call's results.
function replay(messages: readonly Message[], sent: readonly Notice[]) {
  const placed: Message[] = [];
  const due: Message[] = [];
  for (const entry of messages) {
    if (entry.role !== "tool") placed.push(...due.splice(0));
    placed.push(entry);
    due.push(...sent.filter(({ after }) => after === entry.id).map(({ text }) => message(text)));
  }
  return [...placed, ...due];
}

export function notices(storage: Plugin.Context["storage"], fail: (error: unknown) => void) {
  const load = async (sessionID: string) => {
    try {
      const saved = await storage.get(key(sessionID));
      return valid(saved) ? saved : [];
    } catch (error) {
      fail(error);
    }
  };

  const place = async (request: Request, notice?: string) => {
    const { sessionID, messages } = request;
    const saved = await load(sessionID);
    if (!saved?.length && notice === undefined) return;
    const shown = messages.flatMap(({ id }) => saved?.filter(({ after }) => after === id) ?? []);
    const text = frame(notice ?? none);
    const last = shown.at(-1);
    const stands = last ? last.text === text : notice === undefined;
    const after = messages.findLast(({ id }) => id !== undefined)?.id;
    if (stands || after === undefined) {
      request.messages = replay(messages, shown);
      if (!stands) request.messages.push(message(text));
      return;
    }
    const next = [...shown, { after, text }];
    request.messages = replay(messages, next);
    if (saved) await storage.set(key(sessionID), next).catch(fail);
  };

  const forget = (sessionID: string) => storage.remove(key(sessionID)).catch(fail);

  const sweep = async (store: string, after?: string): Promise<void> => {
    const page = await storage.scan({ prefix, after, limit: 1000 });
    const ids = page.entries.map((entry) => entry.key.slice(prefix.length));
    const lost = opened(store, (db) => db.query<{ id: string }, [string]>(gone).all(JSON.stringify(ids)));
    await Promise.all(lost.map(({ id }) => forget(id)));
    if (page.next) await sweep(store, page.next);
  };

  return { place, forget, sweep };
}
