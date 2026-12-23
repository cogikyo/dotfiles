import { Plugin } from "@opencode/plugin";
import { Effect, Fiber } from "effect";
import { located, opened } from "../mail/store.ts";
import { active, casing, maintainer, pins } from "../sessions/roles.ts";
import { split, tag, title as fallback } from "../sessions/tags.ts";
import { serial } from "../sessions/writes.ts";
import { alnum, MAX_CHARS, MAX_WORDS, MINOR, titleCase, tokens } from "./case.ts";
import { api, pinned } from "./rpc.ts";

const TRIGGER = 2;
const COOLDOWN_MS = 5 * 60_000;
const WORDS = 3;
const OPENING = 2;
const SAMPLED = 4;
const LATEST = 3;
const MESSAGE_CHARS = 400;
const FIXING = Symbol.for("opencode.retitle.fixing");
const ORCHESTRATOR =
  "Orchestrator mode: the user gave this session an all-caps title. Follow Delegation in COLLAB.md, which says what this changes.";

const watched = [
  "session.inbox.enqueued",
  "session.moved",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
  "session.created",
  "session.renamed",
  "session.forked",
] as const;

type State = { count: number; wrote: number; running: boolean };

const typed = `
  SELECT json_extract(data, '$.text') AS text FROM session_message
  WHERE session_id = ?1 AND type = 'user' ORDER BY seq`;

/** Reads past compactions; ctx.session.context starts at the latest completed compaction. */
function history(sessionID: string, file: string) {
  const rows = opened(file, (db) => db.query<{ text: unknown }, [string]>(typed).all(sessionID));
  return rows.flatMap((row) => (typeof row.text === "string" ? [row.text] : []));
}

function human(text: string) {
  const plain = text
    .replace(/\[Image \d+\]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return plain.split(" ").length >= WORDS ? plain : undefined;
}

function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function transcript(texts: readonly string[]) {
  const said = texts.flatMap((text) => human(text) ?? []);
  if (said.length === 0) return undefined;
  const middle = Math.max(0, said.length - OPENING - LATEST);
  const picks = [
    ...new Set([
      ...Array.from({ length: OPENING }, (_, index) => index),
      ...Array.from({ length: SAMPLED }, (_, index) => OPENING + Math.floor(((index + 0.5) * middle) / SAMPLED)),
      ...Array.from({ length: LATEST }, (_, index) => said.length - LATEST + index),
    ]),
  ]
    .filter((index) => index >= 0 && index < said.length)
    .toSorted((a, b) => a - b);
  return [
    `The user has sent ${said.length} messages; a selection follows, oldest first, numbered by position:`,
    "<messages>",
    ...picks.map((index) => `#${index + 1} ${clip(said[index] ?? "", MESSAGE_CHARS)}`),
    "</messages>",
  ].join("\n");
}

function request(title: string | undefined, context: string) {
  return [
    "Name this coding session so the user can find it later by scanning or searching a list of sessions.",
    ...(title ? [`Current title: ${title}`] : []),
    context,
    "Write a 2-4 word title in Title Case that names the session's main work by its concrete subject, such as the feature, component, file, or bug, in the language of the user messages.",
    "Judge the whole session: early messages usually state the goal, and later messages usually refine or follow up on it.",
    'Approvals, "continue", formatting or length requests, and instructions about how to reply never name a session.',
    ...(title
      ? [
          "If the current title still names the main work, reply with it unchanged; change it only when the main work has clearly moved to a different task.",
        ]
      : []),
    "Reply with the title only.",
  ].join("\n");
}

function clean(raw: string) {
  const line =
    raw
      .replace(/<think>[\s\S]*?<\/think>/gu, "")
      .split("\n")
      .map((value) => value.trim())
      .find(Boolean) ?? "";
  const title = line
    .replace(/^#+\s+/u, "")
    .replace(/^title:\s*/iu, "")
    .replace(/[*`]/gu, "")
    .replace(/^["'“”‘’]+|["'“”‘’.]+$/gu, "")
    .trim();
  return fit(title);
}

function fit(title: string) {
  return titleCase(clip(cut(title), MAX_CHARS));
}

const filler = (token = "") => !alnum(token) || MINOR.has(token.toLowerCase());

const count = (title: string) => tokens(title).filter(alnum).length;

type Titled = Parameters<typeof active>[0];

const standing = (session: Titled) => pins(session.title, active(session));

const fixed = (session: Titled) =>
  standing(session) || session.metadata?.userTitle === split(session.title ?? "").plain;

function landed(saved: { title: string } | undefined) {
  if (!saved) throw new Error("retitle: the title changed first; run the command again");
  return saved;
}

function cut(title: string) {
  const all = tokens(title);
  const kept: string[] = [];
  let words = 0;
  for (const token of all) {
    if (alnum(token) && ++words > MAX_WORDS) break;
    kept.push(token);
  }
  if (kept.length === all.length) return kept.join(" ");
  while (kept.length > 1 && filler(kept.at(-1))) kept.pop();
  return kept.join(" ");
}

function shortening(title: string) {
  return [
    `Shorten this coding session title to at most ${MAX_WORDS} words in Title Case, keeping its concrete subject: ${title}`,
    "Reply with the title only.",
  ].join("\n");
}

// Every plugin copy sees each global rename, so one claims the session and the rest mark it for a recheck.
function fixing() {
  const host = globalThis as typeof globalThis & { [FIXING]?: Map<string, boolean> };
  return (host[FIXING] ??= new Map());
}

export default Plugin.define({
  id: "retitle",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("retitle: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const states = new Map<string, State>();
    const owned = new Set<string>();
    const controller = new AbortController();
    const file = located(ctx.app.channel);

    const state = (sessionID: string) => {
      const current = states.get(sessionID) ?? { count: 0, wrote: 0, running: false };
      states.set(sessionID, current);
      return current;
    };

    const generate = async (sessionID: string, title: string | undefined) => {
      const context = transcript(history(sessionID, file));
      if (!context) throw new Error("retitle: the session has no user messages to title");
      const { data: agent } = await ctx.agent.get({ agentID: "title" });
      const { text } = await ctx.generate.text({ prompt: request(title, context), model: agent.model });
      return clean(text);
    };

    const write = (
      sessionID: string,
      from: string | undefined,
      title: string,
      open: (latest: Titled) => boolean = () => true,
    ) =>
      serial(sessionID, async () => {
        const latest = await ctx.session.get({ sessionID });
        if (latest.title !== from || !open(latest)) return undefined;
        await ctx.session.update({ sessionID, title });
        const current = state(sessionID);
        current.wrote = Date.now();
        current.count = 0;
        return { title };
      });

    const retitle = async (sessionID: string) => {
      const current = states.get(sessionID);
      if (!current || current.running || current.count < TRIGGER) return;
      if (Date.now() - current.wrote < COOLDOWN_MS) return;
      current.running = true;
      try {
        const session = await ctx.session.get({ sessionID });
        if (session.parentID || !session.title || tag(session.title) || fixed(session)) return;
        current.count = 0;
        const title = await generate(sessionID, session.title);
        if (!title || session.title.toLowerCase() === title.toLowerCase()) return;
        await write(sessionID, session.title, title, (latest) => !controller.signal.aborted && !fixed(latest));
      } finally {
        current.running = false;
      }
    };

    const manual = async (sessionID: string, caps: boolean) => {
      const session = await ctx.session.get({ sessionID });
      if (session.parentID) throw new Error("retitle: child sessions keep their delegated titles");
      if (tag(session.title)?.flags.includes("refusals"))
        throw new Error("retitle: sessions flagged REFUSALS keep their messages away from the title model");
      const title = await generate(sessionID, undefined);
      if (!title) throw new Error("retitle: the title model returned no title");
      const { prefix } = split(session.title ?? "");
      const assignment = active(session);
      const next = maintainer(assignment) ? casing(title, assignment) : caps ? title.toUpperCase() : title;
      return landed(await write(sessionID, session.title, prefix + next));
    };

    const comply = async (plain: string) => {
      if (count(plain) <= MAX_WORDS) return plain;
      const short = await ctx.agent
        .get({ agentID: "title" })
        .then(({ data: agent }) =>
          ctx.generate.text({ prompt: shortening(plain), model: agent.model }, { signal: controller.signal }),
        )
        .then(({ text }) => clean(text))
        .catch((error: unknown) => {
          log(Effect.logWarning("retitle: shortening failed; cutting instead", { error: String(error) }));
          return "";
        });
      const title = short || fit(plain);
      return pinned(plain) ? title.toUpperCase() : title;
    };

    const check = async (sessionID: string) => {
      const session = await ctx.session.get({ sessionID });
      if (session.parentID || !session.title) return;
      const { prefix, plain } = split(session.title);
      if (plain === fallback({ time: session.time })) return;
      const next = casing(await comply(plain), active(session));
      if (!next || next === plain || controller.signal.aborted) return;
      await serial(sessionID, async () => {
        const latest = await ctx.session.get({ sessionID });
        if (latest.title === session.title) await ctx.session.update({ sessionID, title: prefix + next });
      });
    };

    const enforce = async (sessionID: string) => {
      const claims = fixing();
      if (claims.has(sessionID)) return void claims.set(sessionID, true);
      try {
        do {
          claims.set(sessionID, false);
          await check(sessionID);
        } while (claims.get(sessionID));
      } finally {
        claims.delete(sessionID);
      }
    };

    await ctx.rpc.register(api, {
      now: async ({ sessionID }) => {
        const { title } = await ctx.session.get({ sessionID });
        return manual(sessionID, pinned(title));
      },
      caps: async ({ sessionID, on }) => {
        const session = await ctx.session.get({ sessionID });
        const assignment = active(session);
        if (maintainer(assignment)) {
          const { prefix, plain } = split(session.title ?? "");
          if (on || !plain)
            throw new Error("retitle: a Maintainer keeps a Title Case title; change its role to pin caps");
          return landed(await write(sessionID, session.title, prefix + casing(plain, assignment)));
        }
        if (!on) return manual(sessionID, false);
        if (!session.title) throw new Error("retitle: the session has no title to pin");
        return landed(await write(sessionID, session.title, session.title.toUpperCase()));
      },
    });

    await ctx.session.hook("context", async (event) => {
      // Context is location-scoped, so this mark lets only this copy retitle on a global success event.
      owned.add(event.sessionID);
      try {
        const session = await ctx.session.get({ sessionID: event.sessionID });
        if (!session.parentID && pinned(session.title)) event.system.push({ type: "text", text: ORCHESTRATOR });
      } catch (error) {
        log(Effect.logError("retitle: orchestrator mode failed", { sessionID: event.sessionID, error: String(error) }));
      }
    });

    const watch = async () => {
      for await (const event of ctx.event.subscribe({ types: watched, signal: controller.signal })) {
        if (
          event.type === "session.inbox.enqueued" &&
          event.data.item.type === "user" &&
          human(event.data.item.payload.text)
        )
          state(event.data.sessionID).count++;
        if (
          event.type === "session.moved" ||
          event.type === "session.execution.failed" ||
          event.type === "session.execution.interrupted"
        )
          owned.delete(event.data.sessionID);
        if (event.type === "session.deleted") {
          states.delete(event.data.sessionID);
          owned.delete(event.data.sessionID);
        }
        if (event.type === "session.created" || event.type === "session.renamed" || event.type === "session.forked")
          enforce(event.data.sessionID).catch((error: unknown) =>
            log(
              Effect.logError("retitle: title rule failed", { sessionID: event.data.sessionID, error: String(error) }),
            ),
          );
        if (event.type === "session.execution.succeeded" && owned.delete(event.data.sessionID)) {
          retitle(event.data.sessionID).catch((error: unknown) =>
            log(Effect.logError("retitle: failed", { sessionID: event.data.sessionID, error: String(error) })),
          );
        }
      }
    };
    watch().catch((error: unknown) => log(Effect.logError("retitle: event stream failed", { error: String(error) })));

    return () => controller.abort();
  },
});
