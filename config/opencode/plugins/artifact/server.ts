import { Plugin } from "@opencode/plugin";
import { Effect, Equivalence, Fiber, Schema } from "effect";
import path from "node:path";
import { plain } from "../mail/mail.ts";
import { tag } from "../sessions/tags.ts";
import { api, Slot, type View } from "./rpc.ts";
import type { Entry } from "./targets.ts";
import { NUDGE, tracker } from "./tracker.ts";

const ARTIFACT = "artifact/";
const BIND = "bind/";

const Name = Schema.String.annotate({
  description: "Name the destination in 1 to 34 display cells on one line without `/`. A new name needs `links`.",
}).pipe(
  Schema.decodeTo(
    Schema.Trim.check(
      Schema.isPattern(/^[^/\p{Cc}\p{Zl}\p{Zp}]+$/u, {
        message: "An artifact name is one nonempty line without `/`.",
      }),
    ),
  ),
);

function fits(name: string) {
  const width = Bun.stringWidth(name);
  return width > 0 && width <= 34;
}

const legacy = /^.{1,40}$/u;
const validName = (name: unknown): name is string => Schema.is(Name)(name) && (fits(name) || legacy.test(name));

const web = (value: string) => /^https?:\/\//u.test(value) && URL.canParse(value);

const Link = Schema.Trim.check(
  Schema.makeFilter((value: string) => !/\p{Cc}/u.test(value) && (path.isAbsolute(value) || web(value)), {
    message: "A link is an http or https URL or an absolute filesystem path.",
  }),
);

const Links = Schema.Array(Link).check(Schema.isMinLength(1, { message: "Give at least one link." }));

const Artifact = Schema.Struct({ links: Links });
type Artifact = typeof Artifact.Type;
const valid = Schema.is(Artifact);

const Input = Schema.Struct({
  attach: Schema.optionalKey(Name),
  links: Schema.optionalKey(Links).annotate({
    description:
      "With `attach`: http or https URLs or absolute filesystem paths, the main one first. Replaces the artifact's links; omit to keep them.",
  }),
  detach: Schema.optionalKey(Schema.Literal(true)).annotate({
    description: "Remove this session's attachment; the artifact itself stays.",
  }),
  slot: Schema.optionalKey(Schema.NullOr(Slot)).annotate({
    description:
      "Only when the user asks to attach the artifact to a numbered Firefox tab, such as `leadpier` tab 2: `{ snapshot, tab }` names a hyprd browser snapshot and tab 1 to 8, counted like Alt+1–8. Opening the main link from the sidebar or `/artifact` then replaces whatever page that tab holds at that moment in the current workspace's snapshot window. `null` clears it. Pass it with `attach` or alone for the current artifact; it needs an http or https main link.",
  }),
});
type Input = typeof Input.Type;

const description = [
  "Show or change the artifact this session tends: a ticket or PR, a site or preview page, a directory, or a specific code file.",
  "Call with {} to show its name, links, and the other sessions attached to it.",
  "`attach` binds this session to an artifact, moving any earlier binding; reuse an existing artifact name when one matches, and attach again when focus moves to another artifact.",
  "`detach` removes the binding.",
  "`slot` makes the main link open in place of a numbered Firefox tab for this session only; set it only when the user asks.",
  "Attach directly; never ask the user through `question` first.",
  "Only root sessions can call it.",
].join(" ");

const tab = (slot: Slot) => `Firefox tab ${slot.tab} of snapshot "${slot.snapshot}"`;

// Keep this text a function of name, link, and slot only: Anthropic requests carry system text in the first user message, so any change rebuilds the prompt cache.
function line(name: string, link: string, slot?: Slot) {
  return [
    `This session is attached to the artifact "${name}" (${link}).`,
    ...(slot ? [`Opening it from the sidebar or \`/artifact\` loads it in ${tab(slot)}.`] : []),
    "Call `artifact` for its links and the other sessions attached to it.",
    "Before stating what the artifact serves or runs, read its live state at its source.",
  ].join(" ");
}

function explain(error: unknown) {
  return error instanceof Error ? error.message : JSON.stringify(error);
}

const missing = Schema.is(Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") }));

const same = Equivalence.Array(Equivalence.String);

const Binding = Schema.Struct({ name: Schema.String, slot: Schema.optionalKey(Slot) });
type Binding = typeof Binding.Type;
const binding = Schema.is(Binding);

const parse = (value: unknown): Binding | undefined =>
  typeof value === "string" ? { name: value } : binding(value) ? value : undefined;

const alike = Schema.toEquivalence(Binding);

function settle(was: Binding | undefined, name: string, slot: Slot | null | undefined, main?: string): Binding {
  if (slot && !web(main ?? "")) throw new Error("artifact: `slot` needs an http or https main link");
  const kept = slot === undefined && was?.name === name ? was.slot : slot;
  return kept ? { name, slot: kept } : { name };
}

const active = (bound: Binding, links: readonly string[]) => (web(links[0]) ? bound.slot : undefined);

const attached = (name: string, slot?: Slot) =>
  slot ? `Attached to "${name}"; its main link opens in ${tab(slot)}.` : `Attached to "${name}".`;

function render(view: View) {
  return [
    `Artifact "${view.name}"`,
    "Links:",
    ...view.links.map((link) => `- ${link}`),
    ...(view.slot ? [`The main link opens in ${tab(view.slot)}.`] : []),
    view.sessions.length ? "Other sessions:" : "Other sessions: none.",
    ...view.sessions.map((session) => `- ${session.title} (${session.id})`),
  ].join("\n");
}

function store(ctx: Plugin.Context) {
  const scan = async (prefix: string, after?: string): Promise<{ key: string; value: unknown }[]> => {
    const page = await ctx.storage.scan({ prefix, after, limit: 1000 });
    return page.next ? [...page.entries, ...(await scan(prefix, page.next))] : [...page.entries];
  };

  const attachment = async (sessionID: string) => parse(await ctx.storage.get(BIND + sessionID));

  const bound = async (sessionID: string) => (await attachment(sessionID))?.name;

  const record = async (name: string): Promise<Artifact | undefined> => {
    const value = await ctx.storage.get(ARTIFACT + name);
    return valid(value) ? value : undefined;
  };

  const members = async (name: string, self: string) => {
    const ids = (await scan(BIND))
      .filter((entry) => parse(entry.value)?.name === name)
      .map((entry) => entry.key.slice(BIND.length))
      .filter((id) => id !== self);
    const found = await Promise.all(
      ids.map((sessionID) =>
        ctx.session.get({ sessionID }).catch(async (error: unknown) => {
          if (!missing(error)) throw error;
          // Clean up here: `session.deleted` reaches only the plugin copy at the session's location, but this lookup is global.
          await ctx.storage.remove(BIND + sessionID);
        }),
      ),
    );
    return found.flatMap((session) =>
      session && !tag(session.title)?.state ? [{ id: session.id, title: plain(session) }] : [],
    );
  };

  const current = async (sessionID: string) => {
    const was = await attachment(sessionID);
    const found = was && (await record(was.name));
    if (!was || !found) return;
    const slot = active(was, found.links);
    return { name: was.name, links: found.links, ...(slot && { slot }) };
  };

  const view = async (sessionID: string): Promise<View | undefined> => {
    const shown = await current(sessionID);
    return shown && { ...shown, sessions: await members(shown.name, sessionID) };
  };

  const names = async () => (await scan(ARTIFACT)).map((entry) => entry.key.slice(ARTIFACT.length));

  const entries = async (): Promise<Entry[]> =>
    (await scan(ARTIFACT)).flatMap((entry) =>
      valid(entry.value) ? [{ name: entry.key.slice(ARTIFACT.length), links: entry.value.links }] : [],
    );

  return { scan, attachment, bound, record, current, view, names, entries };
}

async function show(kv: ReturnType<typeof store>, sessionID: string) {
  const artifact = await kv.view(sessionID);
  if (artifact) return render(artifact);
  const names = (await kv.names()).map((name) => `"${name}"`);
  return names.length
    ? `Not attached to an artifact. Existing artifacts: ${names.join(", ")}.`
    : "Not attached to an artifact, and none exist yet.";
}

type Hooks = {
  readonly changed: () => Promise<unknown>;
  readonly note: (sessionID: string, links: readonly string[], detached: boolean) => Promise<unknown>;
};

function binder(ctx: Plugin.Context, kv: ReturnType<typeof store>, { changed, note }: Hooks) {
  const attach = async (sessionID: string, name: string, links?: readonly string[], slot?: Slot | null) => {
    const found = await kv.record(name);
    if (!found) {
      if (!fits(name)) throw new Error("artifact: use 1 to 34 display cells for a new name");
      if (!links) throw new Error(`artifact: "${name}" is new; give it at least one link in \`links\``);
    }
    const next = links ?? found?.links ?? [];
    const was = await kv.attachment(sessionID);
    const bound = settle(was, name, slot, next[0]);
    const relink = links !== undefined && !(found && same(found.links, links));
    const rebind = !was || !alike(was, bound);
    if (relink) await ctx.storage.set(ARTIFACT + name, { links });
    if (rebind) await ctx.storage.set(BIND + sessionID, bound.slot ? bound : name);
    if (relink || rebind) await changed();
    await note(sessionID, next, false);
    return attached(name, active(bound, next));
  };

  const detach = async (sessionID: string) => {
    const was = await kv.bound(sessionID);
    const found = was === undefined ? undefined : await kv.record(was);
    await note(sessionID, found?.links ?? [], true);
    if (was === undefined) return "Not attached to an artifact.";
    await ctx.storage.remove(BIND + sessionID);
    await changed();
    return `Detached from "${was}"; the artifact stays.`;
  };

  const reslot = async (sessionID: string, slot: Slot | null) => {
    const was = await kv.bound(sessionID);
    if (was === undefined) throw new Error("artifact: attach to an artifact before setting `slot`");
    return attach(sessionID, was, undefined, slot);
  };

  return (input: Input, sessionID: string) => {
    if (input.attach !== undefined && input.detach) throw new Error("artifact: pass `attach` or `detach`, not both");
    if (input.links && input.attach === undefined) throw new Error("artifact: `links` goes with `attach`");
    if (input.detach && input.slot !== undefined) throw new Error("artifact: `detach` already clears the slot");
    if (input.detach) return detach(sessionID);
    if (input.attach !== undefined) return attach(sessionID, input.attach, input.links, input.slot);
    if (input.slot !== undefined) return reslot(sessionID, input.slot);
    return show(kv, sessionID);
  };
}

async function reconcile(ctx: Plugin.Context, kv: ReturnType<typeof store>) {
  const entries = await kv.scan(NUDGE);
  await Promise.all(
    entries.map((entry) =>
      ctx.session.get({ sessionID: entry.key.slice(NUDGE.length) }).then(
        () => undefined,
        (error: unknown) => (missing(error) ? ctx.storage.remove(entry.key) : undefined),
      ),
    ),
  );
}

export default Plugin.define({
  id: "artifact",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("artifact: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const fail = (what: string, error: unknown) =>
      log(Effect.logError(`artifact: ${what} failed`, { error: explain(error) }));

    const kv = store(ctx);
    const { current, view } = kv;
    const nudger = tracker(ctx, kv);
    const note = (sessionID: string, links: readonly string[], detached: boolean) =>
      nudger.touched(sessionID, links, detached).catch((error: unknown) => fail("artifact nudge state", error));

    const rpc = await ctx.rpc.register(api, {
      state: async ({ sessionID }) => {
        const artifact = await view(sessionID);
        return artifact ? { artifact } : {};
      },
      bindings: async ({ roots }) => {
        const entries = await Promise.all(
          Array.from(new Set(roots), async (root) => {
            const name = await kv.bound(root);
            if (validName(name) && (await kv.record(name))) return [root, name] as const;
          }),
        );
        return Object.fromEntries(entries.filter((entry) => entry !== undefined));
      },
    });

    const run = binder(ctx, kv, { changed: () => rpc.events.emit("changed", {}), note });

    await ctx.session.hook("context", async (event) => {
      try {
        const shown = await current(event.sessionID);
        if (shown) event.system.push({ type: "text", text: line(shown.name, shown.links[0], shown.slot) });
      } catch (error) {
        fail("context", error);
      }
      try {
        event.messages = await nudger.context(event.sessionID, event.messages);
      } catch (error) {
        fail("context nudge", error);
      }
    });

    await ctx.tool.hook("execute.after", async (event) => {
      await nudger.after(event).catch((error: unknown) => fail("tool nudge", error));
    });

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "artifact",
        description,
        input: Input,
        options: { codemode: false },
        execute: async (input, context) => {
          const session = await ctx.session.get({ sessionID: context.sessionID });
          if (session.parentID)
            throw new Error("artifact: only root sessions attach to artifacts; report to your parent instead");
          return { content: await run(input, session.id) };
        },
      }),
    );

    void reconcile(ctx, kv).catch((error: unknown) => fail("reconcile nudges", error));

    return nudger.watch(fail);
  },
});
