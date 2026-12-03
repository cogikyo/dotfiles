import { MouseButton, type MouseEvent } from "@opentui/core";
import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js";
import { configured } from "../compact/limits.ts";
import { hover, Section, spinner } from "../context/section.tsx";
import { colors, roles } from "../statusline/palette.ts";
import { asks, show, type Ask } from "./grok.ts";
import { strain, usage, type Usage } from "./label.ts";
import { api } from "./rpc.ts";

type Context = Plugin.Context;
type Session = ReturnType<Context["data"]["session"]["list"]>[number];
type Shell = ReturnType<Context["data"]["shell"]["list"]>[number];
type Location = Session["location"];
type Status = "running" | "idle" | "error" | "interrupted";
type Action = "steer" | "interrupt" | "continue" | "open";
type Row = Usage & { session: Session; name: string; status: Status };
type Bot = { ask: Ask; shell: Shell };

const glyph = {
  idle: "\u{f03e6}",
  error: "\u{f015c}",
};

const laneOf = (session: Session) => (typeof session.metadata?.lane === "string" ? session.metadata.lane : undefined);

const nameOf = (session: Session) => laneOf(session) ?? session.title ?? session.id;

function status(context: Context, session: Session): Status {
  if (context.data.session.status(session.id) === "running") return "running";
  if (session.outcome === "failed") return "error";
  return session.outcome === "interrupted" ? "interrupted" : "idle";
}

function lanes(context: Context, rootID: string) {
  return context.data.session
    .list()
    .filter((session) => session.parentID === rootID && session.metadata?.closed === undefined)
    .filter((session) => laneOf(session) !== undefined || status(context, session) !== "idle");
}

function locations(context: Context, family: Set<string>) {
  const refs = new Map<string, Location>();
  for (const id of family) {
    const location = context.data.session.get(id)?.location;
    if (location) refs.set(location.directory, location);
  }
  return [...refs.values()];
}

function bots(context: Context, family: Set<string>, places: Location[]): Bot[] {
  return places
    .flatMap((location) => context.data.shell.list(location))
    .filter((shell) => shell.status === "running")
    .filter((shell) => typeof shell.metadata.sessionID === "string" && family.has(shell.metadata.sessionID))
    .flatMap((shell) => asks(shell.command).map((ask) => ({ ask, shell })));
}

function row(context: Context, session: Session): Row {
  return {
    session,
    name: nameOf(session),
    status: status(context, session),
    ...usage(context, session),
  };
}

async function close(context: Context, rootID: string, sessions: Session[]) {
  const directory = context.data.session.get(rootID)?.location.directory;
  const names = new Map(sessions.map((session) => [session.id, nameOf(session)]));
  try {
    const outcomes = await context.client
      .rpc(api)
      .close({ sessionID: rootID, lanes: [...names.keys()] }, directory ? { location: { directory } } : undefined);
    const skipped = outcomes.filter((outcome) => outcome.skipped !== undefined);
    const closed = outcomes.length - skipped.length;
    context.ui.toast.show({
      message: [
        `Closed ${closed} lane${closed === 1 ? "" : "s"}`,
        ...skipped.map((outcome) => `Skipped ${names.get(outcome.lane) ?? outcome.lane}: ${outcome.skipped}`),
      ].join("\n"),
      variant: skipped.length ? "warning" : "info",
    });
  } catch (error) {
    context.ui.toast.show({
      title: "Failed to close lanes",
      message: error instanceof Error ? error.message : JSON.stringify(error),
      variant: "error",
    });
  }
}

async function act(context: Context, session: Session) {
  const name = nameOf(session);
  const action = await context.ui.dialog.select<Action>({
    title: `Lane ${name}`,
    options: [
      { title: "Steer", value: "steer", description: "Send a message into the running turn" },
      { title: "Interrupt", value: "interrupt", description: "Stop the current turn" },
      { title: "Continue", value: "continue", description: 'Send "Continue."; the parent is not notified' },
      { title: "Open", value: "open", description: "Switch to the child session" },
    ],
  });
  if (action === undefined) return;
  if (action === "open") return context.ui.router.navigate({ type: "session", sessionID: session.id });
  if (action === "interrupt") return void (await context.client.session.interrupt({ sessionID: session.id }));
  const text =
    action === "continue"
      ? "Continue."
      : await context.ui.dialog.prompt({ title: `Steer ${name}`, placeholder: "Message" });
  if (!text?.trim()) return;
  await context.client.session.prompt({ sessionID: session.id, text, delivery: "steer" });
  context.ui.toast.show({ message: action === "continue" ? `Continued ${name}` : `Steered ${name}`, variant: "info" });
}

function Sidebar(props: { context: Context; sessionID: string }) {
  const root = createMemo(() => props.context.data.session.get(props.sessionID)?.parentID === undefined);
  const rows = createMemo(() =>
    (root() ? lanes(props.context, props.sessionID) : [])
      .map((session) => row(props.context, session))
      .toSorted((left, right) => left.name.localeCompare(right.name)),
  );
  const family = createMemo(
    () => new Set(root() ? [props.sessionID, ...props.context.data.session.family(props.sessionID)] : []),
  );
  const places = createMemo(() => locations(props.context, family()));
  const asking = createMemo(() => bots(props.context, family(), places()));
  const sessions = createMemo(() => rows().map((entry) => entry.session), [], {
    equals: (left, right) => left.length === right.length && left.every((session, at) => session === right[at]),
  });
  const width = createMemo(() => ({
    model: Math.max(0, ...rows().map((entry) => entry.model.length)),
    spent: Math.max(0, ...rows().map((entry) => entry.spent.length)),
  }));
  const frame = spinner(() => asking().length > 0 || rows().some((entry) => entry.status === "running"));
  createEffect(() => {
    for (const entry of rows()) void props.context.data.session.message.sync(entry.session.id);
  });
  createEffect(() => {
    for (const location of places()) void props.context.data.shell.sync(location);
  });

  return (
    <Show when={rows().length + asking().length}>
      <Section context={props.context} title="Lanes" detail={String(rows().length + asking().length)}>
        <For each={sessions()}>
          {(session) => <Lane context={props.context} session={session} width={width()} frame={frame()} />}
        </For>
        <For each={asking()}>{(bot) => <Grok context={props.context} bot={bot} frame={frame()} />}</For>
      </Section>
    </Show>
  );
}

function Lane(props: { context: Context; session: Session; width: { model: number; spent: number }; frame: string }) {
  const [hovered, setHovered] = createSignal(false);
  const [aimed, setAimed] = createSignal(false);
  const entry = createMemo(() => row(props.context, props.session));
  const [buffer] = createResource(
    () => props.session.location.directory,
    (dir) => configured(props.context, dir),
  );
  const theme = () => props.context.theme.text;
  const named = () => laneOf(entry().session) !== undefined;
  const closable = () => entry().status !== "running";
  const icon = () => {
    if (aimed() && closable()) return glyph.error;
    if (entry().status === "running") return props.frame;
    return entry().status === "error" ? glyph.error : glyph.idle;
  };
  const tone = () => {
    if (aimed() && closable()) return theme().muted;
    if (entry().status === "running") return colors.green;
    if (entry().status === "error") return colors.red;
    return entry().status === "interrupted" ? colors.yellow : theme().muted;
  };
  const ink = () => {
    if (hovered()) return hover;
    return named() ? theme().base : theme().muted;
  };
  const [room, setRoom] = createSignal<number>();
  const title = () => {
    const value = entry().name;
    const max = room();
    return max === undefined || value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
  };
  const role = () => roles[entry().session.agent?.split("/")[0] ?? ""] ?? theme().muted;
  const spent = () => (props.width.spent ? ` ${entry().spent.padStart(props.width.spent)}` : "");
  const heat = () => (buffer.state === "ready" ? strain(entry(), buffer()) : undefined) ?? theme().muted;
  const click = (event: MouseEvent) => {
    if (event.button === MouseButton.RIGHT) return void act(props.context, entry().session);
    props.context.ui.router.navigate({ type: "session", sessionID: entry().session.id });
  };

  return (
    <box
      flexDirection="row"
      onMouseUp={click}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
    >
      <text
        fg={tone()}
        wrapMode="none"
        flexShrink={0}
        onMouseOver={() => setAimed(true)}
        onMouseOut={() => setAimed(false)}
        onMouseUp={(event) => {
          if (!closable() || event.button === MouseButton.RIGHT) return;
          event.stopPropagation();
          const { session } = entry();
          if (session.parentID) void close(props.context, session.parentID, [session]);
        }}
      >{`${icon()} `}</text>
      <box
        flexGrow={1}
        flexShrink={1}
        minWidth={0}
        onSizeChange={function () {
          setRoom(this.width);
        }}
      >
        <text fg={ink()} wrapMode="none">
          {title()}
        </text>
      </box>
      <text fg={theme().muted} wrapMode="none" flexShrink={0}>
        {" ["}
        <span style={{ fg: role() }}>{entry().agent}</span>
        {` ${entry().model.padStart(props.width.model)}]`}
      </text>
      <text fg={heat()} wrapMode="none" flexShrink={0}>
        {spent()}
      </text>
    </box>
  );
}

function Grok(props: { context: Context; bot: Bot; frame: string }) {
  const [hovered, setHovered] = createSignal(false);
  const theme = () => props.context.theme.text;
  const fail = (message: string) => props.context.ui.toast.show({ title: "Grok Bot", message, variant: "error" });

  return (
    <box
      flexDirection="row"
      onMouseUp={() => void show(props.bot.ask, props.bot.shell.file, fail)}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
    >
      <text fg={colors.green} wrapMode="none" flexShrink={0}>{`${props.frame} `}</text>
      <box flexGrow={1} flexShrink={1} minWidth={0}>
        <text fg={hovered() ? hover : theme().base} wrapMode="none">
          {props.bot.ask.name}
        </text>
      </box>
      <text fg={theme().muted} wrapMode="none" flexShrink={0}>
        {` [grok-bot${props.bot.ask.pool ? ` ${props.bot.ask.pool}` : ""}]`}
      </text>
    </box>
  );
}

export default Plugin.define({
  id: "lanes",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <Sidebar context={context} sessionID={props.sessionID} />,
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "lanes.pick",
          title: "Steer, interrupt, or continue a lane",
          group: "Session",
          palette: true,
          slash: { name: "lanes" },
          async run() {
            const route = context.ui.router.current();
            if (route.type !== "session") return;
            const rootID = context.data.session.root(route.sessionID);
            const session = await context.ui.dialog.select<Session>({
              title: "Lanes",
              options: lanes(context, rootID).map((child) => ({
                title: nameOf(child),
                value: child,
                description: `${status(context, child)} · ${child.agent ?? ""}`,
              })),
            });
            if (session) await act(context, session);
          },
        },
        {
          id: "lanes.close",
          title: "Close idle lanes",
          description:
            "Close idle lanes and failed or interrupted one-shots so they cannot resume; the next call with a closed name starts a fresh child",
          group: "Session",
          palette: true,
          slash: { name: "lanes-close" },
          async run() {
            const route = context.ui.router.current();
            if (route.type !== "session") return;
            const rootID = context.data.session.root(route.sessionID);
            const idle = lanes(context, rootID).filter((child) => status(context, child) !== "running");
            await close(context, rootID, idle);
          },
        },
      ],
    }));

    return context.data.on("session.metadata.updated", (event) => {
      const { sessionID } = event.data;
      if (!context.data.session.get(sessionID)) return;
      context.data.session.invalidate(sessionID);
      void context.data.session.sync(sessionID);
    });
  },
});
