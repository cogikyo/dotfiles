import { Plugin } from "@opencode/plugin/tui";
import type { BoxRenderable, RGBA } from "@opentui/core";
import { createEffect, createMemo, createResource, createRoot, createSignal, For, on, onCleanup, Show } from "solid-js";
import { configured, lane, scale } from "../compact/limits.ts";
import { cyan, edit, glyph as shortcut, hover } from "../context/section.tsx";
import { indexed, instructions } from "../context/source.ts";
import { measured } from "../lanes/label.ts";
import { Delivery } from "./delivery.tsx";
import { Effort } from "./effort.tsx";
import { gitStatus, place, type GitStatus } from "./git.ts";
import { light } from "./light.ts";
import { Pace } from "./pace.tsx";
import { colors, pressure, tier } from "./palette.ts";
import { mirror } from "./toasts.tsx";
import { animate, clock, heat, lead, mix, period, refresh, tail, Working } from "./working.tsx";

type Context = Plugin.Context;

const poll = 2_000;

const glyph = {
  fire: "\u{328b}",
  water: "\u{328c}",
  filled: "\u{25c9}",
  empty: "\u{25cb}",
  branch: "\u{e725} ",
  worktree: "\u{ec7e} ",
  ahead: "\u{2bad}",
  behind: "\u{2baf}",
  modified: "\u{f417} ",
  staged: "\u{eafc}",
  deleted: "\u{f0683} ",
  untracked: "\u{e370} ",
  stashed: "\u{f0e27} ",
  conflicted: "\u{f47f} ",
  renamed: "\u{f0455} ",
};

const counts = [
  ["ahead", colors.green],
  ["behind", colors.brightRed],
  ["modified", colors.sky],
  ["staged", colors.yellow],
  ["deleted", colors.red],
  ["untracked", colors.yellow],
  ["stashed", colors.muted],
  ["conflicted", colors.pink],
  ["renamed", colors.magenta],
] as const;

export default Plugin.define({
  id: "statusline",
  setup(context) {
    void refresh(); // Read the animations flag up front; `motion()` stays true until it resolves.
    return createRoot((dispose) => {
      const [focused, setFocused] = createSignal(true);
      const focus = () => setFocused(true);
      const blur = () => setFocused(false);
      context.renderer.on("focus", focus);
      context.renderer.on("blur", blur);
      onCleanup(() => {
        context.renderer.off("focus", focus);
        context.renderer.off("blur", blur);
      });
      context.ui.slot({
        replace: "prompt.footer.status",
        render: (input) => <Location context={context} focused={focused} sessionID={input.sessionID} />,
      });
      context.ui.slot({
        append: "prompt.footer",
        render: (input) => <Bar context={context} sessionID={input.sessionID} />,
      });
      context.ui.slot({
        append: "prompt.footer",
        render: (input) => (
          <Usage context={context} sessionID={input.sessionID} mode={input.mode} details={input.showDetails} />
        ),
      });
      context.ui.slot({
        append: "prompt.footer",
        render: (input) => <Working context={context} sessionID={input.sessionID} />,
      });
      context.ui.slot({
        append: "prompt.footer",
        render: (input) => {
          const hue = createMemo(() => lead(context, input.sessionID));
          return (
            <Pace
              context={context}
              on
              hue={hue()}
              open={light}
              fail={(reason) =>
                context.ui.toast.show({ message: `Statusline: light off, ${reason}`, variant: "error" })
              }
            />
          );
        },
      });
      context.ui.slot({
        append: "prompt.footer",
        render: (input) => <Delivery sessionID={input.sessionID} mode={input.mode} />,
      });
      context.ui.slot({
        append: "prompt.footer",
        render: (input) => <Effort mode={input.mode} />,
      });
      const Mirror = mirror(context);
      context.ui.slot({
        append: "sidebar.footer",
        render: (input) => <Footer context={context} sessionID={input.sessionID} Mirror={Mirror} />,
      });
      return dispose;
    });
  },
});

function Location(props: { context: Context; focused: () => boolean; sessionID?: string }) {
  const directory = createMemo(() => {
    const session = props.sessionID ? props.context.data.session.get(props.sessionID) : undefined;
    return (session?.location ?? props.context.location ?? props.context.data.location.default()).directory;
  });
  const [git, setGit] = createSignal<GitStatus | undefined>(undefined, { equals: Bun.deepEquals });
  createEffect(() => onCleanup(watch(directory(), props.focused(), setGit)));
  const [where] = createResource(directory, place);

  return (
    <box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0} marginLeft={1}>
      <text fg={colors.brightBlue} wrapMode="none" flexShrink={0}>
        <b>{props.context.ui.format.path(where()?.path ?? directory())}</b>
      </text>
      <Show when={git()?.branch ? git() : undefined}>
        {(status) => <Git status={status()} worktree={where()?.worktree ?? false} />}
      </Show>
    </box>
  );
}

function watch(dir: string, polling: boolean, set: (status: GitStatus | undefined) => void) {
  let live = true;
  const read = async () => {
    const status = await gitStatus(dir);
    if (live) set(status);
  };
  void read();
  const timer = polling ? setInterval(() => void read(), poll) : undefined;
  return () => {
    live = false;
    clearInterval(timer);
  };
}

function Git(props: { status: GitStatus; worktree: boolean }) {
  const icon = () => (props.worktree ? glyph.worktree : glyph.branch);
  return (
    <text wrapMode="none" truncate flexShrink={1}>
      <span style={{ fg: branchColor(props.status) }}>{` ${icon()}${props.status.branch}`}</span>
      <For each={counts}>
        {([name, fg]) => (
          <Show when={props.status[name] > 0}>
            <span style={{ fg }}>{` ${glyph[name]}${props.status[name]}`}</span>
          </Show>
        )}
      </For>
    </text>
  );
}

function Footer(props: { context: Context; sessionID: string; Mirror: ReturnType<typeof mirror> }) {
  const theme = () => props.context.theme.text;
  const pins = createMemo(() => {
    const session = props.context.data.session.get(props.sessionID);
    return session && instructions(props.context, session);
  });
  const links = () => pins()?.links;
  const query = createMemo(
    () => {
      const file = links()?.project;
      if (!file || !load(props.context, props.sessionID)) return;
      return { file, sessionID: props.sessionID };
    },
    undefined,
    { equals: Bun.deepEquals },
  );
  const [included] = createResource(query, ({ sessionID, file }) => indexed(props.context, sessionID, file));
  const [expanded, expand] = createSignal(false);

  return (
    <props.Mirror>
      <box flexDirection="row" justifyContent={expanded() ? "flex-end" : "space-between"} gap={1}>
        <box flexDirection="row" flexShrink={0} gap={1} visible={!expanded()}>
          <Shortcut context={props.context} file={links()?.soul} icon={shortcut.core} color={colors.green} />
          <text fg={theme().muted} wrapMode="none">
            <span style={{ fg: theme().base }}>
              <b>OpenCode</b>
            </span>
            {` ${props.context.app.version}`}
          </text>
          <Show when={links()?.collab}>
            {(file) => <Shortcut context={props.context} file={file()} icon={shortcut.collab} color={cyan} />}
          </Show>
          <Show when={links()?.routing}>
            {(file) => <Shortcut context={props.context} file={file()} icon={shortcut.routing} color={cyan} />}
          </Show>
        </box>
        <Shortcut
          context={props.context}
          file={links()?.project}
          icon={shortcut.library}
          color={query() && included.state === "ready" && included() ? colors.blue : theme().muted}
          label={pins()?.name}
          expand={expand}
        />
      </box>
    </props.Mirror>
  );
}

function Shortcut(props: {
  context: Context;
  file?: string;
  icon: string;
  color: RGBA;
  label?: string;
  expand?: (value: boolean) => void;
}) {
  const [over, setOver] = createSignal(false);
  let box: BoxRenderable | undefined;
  const hoverLink = (active: boolean) => {
    setOver(active);
    if (!active) props.expand?.(false);
    else if (props.label && box && box.width < Bun.stringWidth(props.label) + (props.file ? 2 : 0))
      props.expand?.(true);
  };
  onCleanup(() => props.expand?.(false));
  return (
    <box
      ref={(node) => (box = node)}
      flexDirection="row"
      minWidth={0}
      flexShrink={1}
      onMouseDown={() => props.file && edit(props.context, props.file)}
      onMouseOver={() => hoverLink(true)}
      onMouseOut={() => hoverLink(false)}
    >
      <Show when={props.file}>
        <text fg={over() ? hover : props.color} wrapMode="none" flexShrink={0}>
          {over() ? shortcut.nvim : props.icon}
        </text>
      </Show>
      <Show when={props.label}>
        <text
          fg={over() && props.file ? hover : props.context.theme.text.muted}
          wrapMode="none"
          truncate
          flexShrink={1}
        >
          {`${props.file ? " " : ""}${props.label}`}
        </text>
      </Show>
    </box>
  );
}

function branchColor(status: GitStatus): RGBA {
  if (status.behind > 0 || status.conflicted > 0) return colors.brightRed;
  if (status.modified > 0) return colors.sky;
  if (status.staged > 0) return colors.yellow;
  if (status.deleted > 0) return colors.red;
  if (status.untracked > 0) return colors.yellow;
  if (status.ahead > 0) return colors.green;
  if (status.renamed > 0) return colors.magenta;
  return colors.blue;
}

function Bar(props: { context: Context; sessionID?: string }) {
  const fill = meter(props);
  const percent = createMemo(() => fill()?.percent);
  const level = createMemo(() => {
    const value = percent();
    return value === undefined ? undefined : tier(value);
  });
  const running = () =>
    props.sessionID !== undefined && props.context.data.session.status(props.sessionID) === "running";
  const now = () => (running() ? clock() : 0);
  let lit = 0;

  createEffect(() => {
    if (running()) onCleanup(animate());
  });
  createEffect(
    on(level, (next, previous) => {
      if (next !== undefined && previous !== undefined && next > previous) lit = performance.now();
    }),
  );
  const dots = createMemo(() => {
    const value = percent();
    return value === undefined ? [] : gauge(value, now(), lit, running());
  });

  return (
    <Show when={percent()}>
      <box position="absolute" top={-2} right={2}>
        <text wrapMode="none">
          <For each={dots().map((_, index) => index)}>
            {(index) => <span style={{ fg: dots()[index]?.fg }}>{dots()[index]?.char}</span>}
          </For>
        </text>
      </box>
    </Show>
  );
}

function gauge(value: number, now: number, lit: number, running: boolean) {
  const level = tier(value);
  const color = pressure(value);
  const dots = [...Array<string>(level + 1).fill(glyph.filled), ...Array<string>(8 - level).fill(glyph.empty)];
  const reach = level + 2;
  const head = Math.floor(((now % period) / period) * (reach + tail));
  const pulse = now ? (0.35 * (1 - Math.cos((Math.PI * now) / period))) / 2 : 0;
  const icon = { char: running ? glyph.fire : glyph.water, fg: mix(color, colors.red, pulse) };
  return [
    icon,
    ...dots.map((char, index) => {
      const step = head - index;
      const wave = now && index < reach && step >= 0 && step <= tail ? 1 - step / (tail + 1) : 0;
      const flash = now && index === level ? Math.max(0, 1 - (now - lit) / 600) : 0;
      return { char, fg: heat(color, Math.max(wave, flash)) };
    }),
  ];
}

function Usage(props: { context: Context; sessionID?: string; mode: "normal" | "shell"; details: boolean }) {
  const theme = () => props.context.theme.text;
  const live = createMemo(() => {
    const id = props.sessionID;
    if (!id) return "";
    const data = props.context.data;
    const agents = data.session.family(id).filter((child) => child !== id && data.session.status(child) === "running");
    const shells = data.shell.list(props.context.location).filter((shell) => shell.metadata.sessionID === id);
    return [plural(agents.length, "subagent"), plural(shells.length, "shell")].filter(Boolean).join(" · ");
  });
  const fill = meter(props);
  const size = createMemo(() => {
    const current = fill();
    if (!current) return "";
    const value = count(current.tokens);
    return current.percent === undefined ? value : `${value} (${Math.round(current.percent)}%)`;
  });

  return (
    <Show
      when={props.mode === "normal"}
      fallback={
        <text fg={theme().base} wrapMode="none" flexShrink={0}>
          esc <span style={{ fg: theme().muted }}>exit shell mode</span>
        </text>
      }
    >
      <box flexDirection="row" flexShrink={0}>
        <Show when={live()}>
          <Command
            context={props.context}
            id="session.child.first"
            label={`${props.context.keymap.shortcuts("session.child.first")[0] ?? ""} ${live()}`.trim()}
          />
        </Show>
        <Show when={props.details && size()}>
          <text fg={theme().muted}>{live() ? " · " : ""}</text>
          <Command context={props.context} id="context.breakdown" label={size()} />
        </Show>
      </box>
    </Show>
  );
}

function Command(props: { context: Context; id: string; label: string }) {
  const [hovered, setHovered] = createSignal(false);
  return (
    <text
      fg={hovered() ? props.context.theme.text.base : props.context.theme.text.muted}
      wrapMode="none"
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={() => props.context.keymap.dispatch(props.id)}
    >
      {props.label}
    </text>
  );
}

function plural(value: number, noun: string) {
  return value ? `${value} ${noun}${value === 1 ? "" : "s"}` : "";
}

function count(tokens: number) {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  return tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}K` : String(tokens);
}

function load(context: Context, sessionID: string) {
  const session = context.data.session.get(sessionID);
  if (!session) return;
  const found = measured(context.data.session.message.list(sessionID), session.revert?.messageID);
  if (!found || found.tokens <= 0) return;
  return { tokens: found.tokens, session, reply: found.last.model };
}

function meter(props: { context: Context; sessionID?: string }) {
  const directory = () => {
    const session = props.sessionID ? props.context.data.session.get(props.sessionID) : undefined;
    return session && lane(session) ? session.location.directory : undefined;
  };
  const [buffer] = createResource(directory, (dir) => configured(props.context, dir));
  return createMemo(() => {
    const current = props.sessionID ? load(props.context, props.sessionID) : undefined;
    if (!current) return;
    const wait = lane(current.session) && buffer.state !== "ready";
    const stop = wait ? undefined : scale(props.context, current.session, buffer.latest, current.reply);
    return { tokens: current.tokens, percent: stop && (current.tokens / stop) * 100 };
  });
}
