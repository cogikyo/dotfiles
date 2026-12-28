import { Plugin } from "@opencode/plugin/tui";
import { TextAttributes, TextNodeRenderable, type BaseRenderable, type TextRenderable } from "@opentui/core";
import { createEffect, createMemo, createRoot, createSignal, onCleanup, Show } from "solid-js";
import { Rail } from "../question/sidebar.tsx";
import { title as sidebarTitle } from "../retitle/title.ts";
import { colors } from "../statusline/palette.ts";
import { dither, looks } from "./dither.ts";
import { links } from "./links.ts";
import { open } from "./open.tsx";
import { detail } from "./park-detail.ts";
import { park, ParkBar, unpark } from "./park-menu.tsx";
import { Proposal } from "./park-proposal.tsx";
import { parked, when } from "./park.ts";
import { pending } from "./pending.ts";
import { role } from "./role.tsx";
import { roleOf } from "./roles.ts";
import { requestMarks, stopped, type Kind, type Picker } from "./rows.tsx";
import { source, type Context } from "./source.ts";
import { projects, ProjectBar } from "./snooze/live.tsx";
import { open as snooze } from "./snooze/picker.tsx";
import { retag, tag, title, type State, type Tag } from "./tags.ts";
import { active, styler } from "./title.ts";

async function edit(context: Context, command: string, change: (current?: Tag) => Tag) {
  const current = context.ui.router.current();
  if (current.type !== "session") return undefined;
  const cached = context.data.session.get(context.data.session.root(current.sessionID));
  if (!cached) return undefined;
  try {
    const session = await context.client.session.get({ sessionID: cached.id });
    const next = change(tag(session.title));
    const text = retag(title(session), next);
    if (text !== session.title) await context.client.session.update({ sessionID: session.id, title: text });
    return { session, tag: next };
  } catch (error) {
    context.ui.toast.show({ title: `/${command} failed`, message: String(error), variant: "error" });
    return undefined;
  }
}

function home(context: Context, directory: string) {
  const router = context.ui.router;
  // The host accepts an untyped home location; clear the old object so Home observes the new directory.
  if (router.current().type === "home") router.navigate({ type: "home" });
  router.navigate({ type: "home", location: { directory } } as { type: "home" });
}

async function mark(context: Context, command: string, state: State) {
  const done = await edit(context, command, (current) => ({ state, flags: current?.flags ?? [] }));
  if (done) home(context, done.session.location.directory);
}

async function refusals(context: Context) {
  const done = await edit(context, "refusals", (current) => {
    const flags = current?.flags ?? [];
    const on = flags.includes("refusals");
    return { state: current?.state, flags: on ? flags.filter((flag) => flag !== "refusals") : [...flags, "refusals"] };
  });
  if (!done) return;
  const hidden = done.tag.flags.includes("refusals");
  context.ui.toast.show({
    message: hidden ? "Agents can no longer see this session" : "Agents can see this session again",
    variant: "info",
  });
}

function tagging(context: Context) {
  return [
    {
      id: "sessions.archive",
      title: "Archive session",
      description: "Mark the session [ARCHIVED] without /done, then start a new one here",
      group: "Session",
      palette: true,
      slash: { name: "archive" },
      run: () => mark(context, "archive", "archived"),
    },
    {
      id: "sessions.research",
      title: "Mark session as research",
      description: "Mark the session [RESEARCH] without /done, then start a new one here",
      group: "Session",
      palette: true,
      slash: { name: "research" },
      run: () => mark(context, "research", "research"),
    },
    {
      id: "sessions.refusals",
      title: "Toggle refusals flag",
      description: "Hide or show this session and its children in the agents' sessions tool",
      group: "Session",
      palette: true,
      slash: { name: "refusals" },
      run: () => refusals(context),
    },
  ] as const;
}

/** The host's 42-cell sidebar less its padding and the cell `retitle/tui.tsx` adds. */
const TITLE_ROOM = 37;

function SessionTitle(props: { context: Context; sessionID: string }) {
  const [node, setNode] = createSignal<TextRenderable>();
  const session = () => props.context.data.session.get(props.sessionID);
  const held = createMemo(() => active(session()));
  const blocked = createMemo(() => {
    const wake = held()?.wake;
    return wake?.kind === "blocked" ? wake.on : undefined;
  });
  const linked = createMemo(() => {
    const initialPeer = blocked();
    if (!initialPeer) return;
    const data = props.context.data.session;
    const sync = () => data.sync(initialPeer).catch(() => undefined);
    void sync();
    return links(props.context, () => data.list(), sync);
  });
  const assigned = createMemo(() => {
    const current = session();
    return current && roleOf(current);
  });
  const look = () => {
    const role = assigned();
    return role && looks[role];
  };
  const room = createMemo(() => TITLE_ROOM - Bun.stringWidth(session()?.title ?? "") - (held() ? 2 : 0) - 1);
  const suffix = createMemo(() => {
    const found = look();
    if (!found) return;
    const cells = dither(found, Math.min(8, room()), found.dots, props.context.theme.background.raised.base);
    if (!cells.length) return;
    return TextNodeRenderable.fromNodes([
      TextNodeRenderable.fromString(" "),
      ...cells.map(({ text, fg }) => TextNodeRenderable.fromString(text, { fg })),
    ]);
  });
  const paint = styler();
  let gone = false;

  const attach = (anchor: BaseRenderable) => {
    queueMicrotask(() => {
      if (gone) return;
      const found = sidebarTitle(anchor);
      if (found && !found.isDestroyed) setNode(found);
    });
  };

  createEffect(() => {
    const base = props.context.theme.text.base;
    paint.apply(node(), held(), base, {
      suffix: suffix(),
      fg: assigned() === "ongoing" ? look()?.color : undefined,
      italic: !!session() && !session()?.parentID && !assigned(),
    });
  });

  onCleanup(() => {
    gone = true;
    paint.clear(node(), props.context.theme.text.base);
  });

  return (
    <>
      <box position="absolute" width={0} height={0} ref={attach} />
      <Show when={held()} keyed>
        {(record) => {
          const info = createMemo(() => detail(props.sessionID, record, linked()?.()));
          const muted = () => props.context.theme.text.muted;
          return (
            <box flexShrink={0}>
              <text fg={muted()}>Parked since {when(record.at)}</text>
              <Show when={info().why}>{(why) => <text fg={props.context.theme.text.base}>{why()}</text>}</Show>
              <text fg={props.context.theme.text.base}>
                <span style={{ fg: muted() }}>{info().prefix ?? "Wake"}: </span>
                {info().wake}
              </text>
              <Show when={info().next}>
                {(next) => (
                  <text fg={props.context.theme.text.base}>
                    <span style={{ fg: muted() }}>Next: </span>
                    {next()}
                  </text>
                )}
              </Show>
            </box>
          );
        }}
      </Show>
    </>
  );
}

const lanes = (count: number) => (count ? ` · ${count} ${count === 1 ? "lane" : "lanes"} returned` : "");

function notice(context: Context, sessionID: () => string) {
  const stops = stopped(context, () => [sessionID()]);
  const stop = createMemo(() => {
    const id = sessionID();
    if (parked(context.data.session.get(id)?.metadata) || context.data.session.status(id) === "running") return;
    return stops(id);
  });
  return (
    <Show when={stop()}>
      {(found) => (
        <box marginBottom={1} flexShrink={0}>
          <Rail borderColor={colors.red} backgroundColor={context.theme.background.raised.base}>
            <text fg={context.theme.text.base} attributes={TextAttributes.BOLD}>
              <span style={{ fg: colors.red }}>{requestMarks.stop.glyph} </span>
              {requestMarks.stop.name} · Review needed
            </text>
            <text fg={context.theme.text.muted}>
              Since {when(found().since)}
              {lanes(found().returned)}
            </text>
          </Rail>
        </box>
      )}
    </Show>
  );
}

export default Plugin.define({
  id: "sessions",
  setup(context) {
    let shown: { kind: Kind } | undefined;
    let generation = 0;
    const route = () => JSON.stringify(context.ui.router.current());
    const list = source(context);
    const [waiting, holds, dispose] = createRoot(
      (dispose) => [pending(context, list.load()), projects(context), dispose] as const,
    );
    const picker: Picker = {
      projects: holds,
      context,
      source: list,
      pending: waiting,
      claim() {
        const mine = ++generation;
        const at = route();
        // Replacing a dialog also resolves undefined, but keeps the host in modal mode.
        return () => generation === mine && route() === at && context.keymap.mode.current() !== "modal";
      },
      hold(kind) {
        generation++;
        const token = { kind };
        shown = token;
        return () => {
          if (shown === token) shown = undefined;
        };
      },
    };

    context.ui.slot({
      append: "session.composer.top",
      render: (input) => <Proposal context={context} sessionID={input.sessionID} />,
    });
    context.ui.slot({
      prepend: "sidebar.content",
      render: (input) => <SessionTitle context={context} sessionID={input.sessionID} />,
    });
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => notice(context, () => input.sessionID),
    });
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => <ProjectBar context={context} projects={holds} id={input.sessionID} />,
    });
    context.ui.slot({
      prepend: "session.composer.top",
      render: () => <ParkBar context={context} />,
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          bind: "ctrl+o",
          title: "Open session",
          group: "Session",
          run: () => {
            if (shown?.kind !== "open") void open(picker, "open");
          },
        },
        {
          bind: "ctrl+r",
          title: "Recent sessions",
          group: "Session",
          enabled: () => !!shown || context.keymap.mode.current() !== "modal",
          run: () => {
            if (shown?.kind !== "recent") void open(picker, "recent");
          },
        },
        {
          bind: "<leader>shift+return",
          title: "Finish session with /done",
          group: "Session",
          run: () => {
            const current = context.ui.router.current();
            if (current.type !== "session") return;
            const sessionID = context.data.session.root(current.sessionID);
            context.client.session
              .command({ sessionID, name: "done", text: "" })
              .catch((error: unknown) =>
                context.ui.toast.show({ title: "/done failed", message: String(error), variant: "error" }),
              );
          },
        },
        role(context),
        {
          id: "sessions.snooze",
          title: "Project Snooze…",
          group: "Session",
          palette: true,
          slash: { name: "snooze" },
          run: () => {
            const route = context.ui.router.current();
            void snooze(context, route.type === "session" ? route.sessionID : undefined);
          },
        },
        park(context),
        unpark(context),
        ...tagging(context),
      ],
    }));

    const stop = list.watch();
    return () => {
      stop();
      dispose();
    };
  },
});
