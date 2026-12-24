import type { Plugin } from "@opencode/plugin/tui";
import type { RGBA, ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  ErrorBoundary,
  For,
  Index,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from "solid-js";
import { colors } from "../statusline/palette.ts";
import {
  add,
  count,
  type Counted,
  type GroupID,
  isUsage,
  matches,
  type Reading,
  reading,
  type Row,
  rows,
  groupSize,
  talk,
  trace,
} from "./breakdown.ts";
import { type Counter, counterFor, type Reason, Uncounted } from "./count.ts";
import { hover, spinner } from "./section.tsx";
import { contextUsage } from "./source.ts";

type Context = Plugin.Context;
type Session = NonNullable<ReturnType<Context["data"]["session"]["get"]>>;
type Figure = Partial<Omit<Row, "name">>;
type Size = Figure & { id: GroupID; name: string; color: RGBA };
type Inner = { rows?: readonly Row[]; failed?: string };
type Line = Figure & { key: string; name: string; color?: RGBA; group?: GroupID; word?: string };

const names: readonly { id: GroupID; name: string; color: RGBA }[] = [
  { id: "conversation", name: "Conversation", color: colors.green },
  { id: "instructions", name: "Instructions", color: colors.sky },
  { id: "tools", name: "Tools", color: colors.blue },
  { id: "codemode", name: "Code Mode", color: colors.magenta },
  { id: "skills", name: "Skills", color: colors.orange },
  { id: "system", name: "System", color: colors.rose },
];

const words: Record<Reason, string> = {
  login: "No login",
  expired: "Login expired",
  offline: "Offline",
  refused: "Refused",
  unavailable: "Unavailable",
};

function explain(error: unknown) {
  const { reason, status } = error instanceof Uncounted ? error : new Uncounted("unavailable");
  return [words[reason], status].filter(Boolean).join(" ");
}

const single: GroupID = "skills";

const number = (tokens: number, signDisplay: "auto" | "exceptZero" = "auto") =>
  tokens.toLocaleString("en-US", { signDisplay }).replace("-", "−");

export function openBreakdown(context: Context) {
  const route = context.ui.router.current();
  const session = route.type === "session" ? context.data.session.get(route.sessionID) : undefined;
  if (!session) return;
  const found = reading(context.data.session.message.list(session.id), session.revert?.messageID);
  if (!found) return;
  context.ui.dialog.show(() => (
    <ErrorBoundary fallback={(error) => <text fg={colors.red}>{explain(error)}</text>}>
      <Frame context={context} title={number(found.tokens)}>
        <Breakdown source={{ context, session, found }} />
      </Frame>
    </ErrorBoundary>
  ));
  context.ui.dialog.set({ size: "medium", centered: true });
}

function Frame(props: { context: Context; title: string; children: JSX.Element }) {
  const dimensions = useTerminalDimensions();
  const text = () => props.context.theme.surface("dialog").text;
  return (
    <box paddingX={dimensions().width < 60 ? 1 : 3} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={text().base}>
          <b>{props.title}</b>
        </text>
        <text fg={text().muted} onMouseUp={() => props.context.ui.dialog.clear()}>
          esc
        </text>
      </box>
      {props.children}
    </box>
  );
}

function Reported(props: { context: Context; found: Reading }) {
  const text = () => props.context.theme.surface("dialog").text;
  const fields = () => {
    const { input, output, reasoning, cache } = props.found.usage;
    return [
      { name: "Cached", tokens: cache.read },
      { name: "Cache write", tokens: cache.write },
      { name: cache.read + cache.write > 0 ? "New" : "Input", tokens: input },
      { name: "Output", tokens: output },
      { name: "Reasoning", tokens: reasoning },
    ].filter((field) => field.tokens > 0);
  };
  return (
    <box>
      <For each={fields()}>
        {(field) => (
          <box flexDirection="row" justifyContent="space-between">
            <text fg={text().base}>{field.name}</text>
            <text fg={text().muted}>{number(field.tokens)}</text>
          </box>
        )}
      </For>
    </box>
  );
}

type Source = { context: Context; session: Session; found: Reading };

async function load(context: Context, session: Session, found: Reading, counter: Counter) {
  const history = trace(await context.client.session.context({ sessionID: session.id }), found.id);
  if (!history) return undefined;
  const usage = await contextUsage(context, session.id, true);
  if (!isUsage(usage)) throw new Uncounted("unavailable");
  if (!matches(session, found, usage)) return undefined;
  const { agent } = context.data.location;
  if (!agent.list(session.location)) await agent.sync(session.location);
  const agents = agent.list(session.location) ?? [];
  return count(counter, { ...usage.prompt, session, model: found.model, history, agents });
}

function counting({ context, session, found }: Source) {
  const closed = new AbortController();
  onCleanup(() => closed.abort());
  createEffect(() => {
    const route = context.ui.router.current();
    if (route.type !== "session" || route.sessionID !== session.id) context.ui.dialog.clear();
  });

  const counter = counterFor(found.model.providerID, closed.signal);
  const [counted, setCounted] = createSignal<Counted>();
  const [stopped, setStopped] = createSignal<{ word?: string } | undefined>(counter ? undefined : {});
  const [open, setOpen] = createSignal<ReadonlySet<GroupID>>(new Set());
  const [inner, setInner] = createSignal<ReadonlyMap<GroupID, Inner>>(new Map());

  onMount(() => {
    if (!counter) return;
    load(context, session, found, counter).then(
      (split) => (split ? setCounted(split) : setStopped({})),
      (error: unknown) => setStopped({ word: explain(error) }),
    );
  });

  const sized = createMemo(() => {
    const now = counted();
    return names.flatMap(({ id, name, color }): Size[] => {
      if (!now) return [{ id, name, color }];
      const figure = groupSize(now, id);
      return figure ? [{ id, name, color, ...figure }] : [];
    });
  });

  const within = (id: GroupID): Line[] => {
    const shown = inner().get(id);
    if (shown?.failed) return [{ key: `${id}/failed`, name: "", word: shown.failed }];
    return (shown?.rows ?? [{ name: "" }]).map((row, at) => Object.assign({ key: `${id}/${at}` }, row));
  };
  const lines = createMemo(() => {
    const list = sized().flatMap(({ id, ...size }) => {
      const head: Line = { key: id, group: id, ...size };
      return open().has(id) ? [head].concat(within(id)) : [head];
    });
    if (!counted()) return list;
    return [...list, { key: "difference", name: "Difference", tokens: found.tokens - add(sized()) }];
  });

  const keep = (id: GroupID, next: Inner) => setInner((was) => new Map(was).set(id, next));
  const fill = (id: GroupID, now: Counted) => {
    if (!counter || inner().get(id)?.rows) return;
    if (id === "conversation")
      return void keep(id, {
        rows: talk(now).map((row) => ("snippet" in row ? { name: row.snippet, tokens: row.tokens, net: true } : row)),
      });
    keep(id, {});
    rows(counter, found.model.id, now.prompt, id).then(
      (list) => keep(id, { rows: list.toSorted((left, right) => right.tokens - left.tokens) }),
      (error: unknown) => keep(id, { failed: explain(error) }),
    );
  };
  const toggle = (id: GroupID | undefined) => {
    const now = counted();
    if (!id || id === single || !now) return;
    const next = new Set(open());
    if (next.delete(id)) return void setOpen(next);
    setOpen(next.add(id));
    fill(id, now);
  };
  const busy = () =>
    !stopped() && (!counted() || [...open()].some((id) => !inner().get(id)?.rows && !inner().get(id)?.failed));
  return { open, stopped, sized, lines, toggle, frame: spinner(() => busy()) };
}

function Breakdown(props: { source: Source }) {
  const { open, stopped, sized, lines, toggle, frame } = untrack(() => counting(props.source));
  const { selected, select, attach } = untrack(() =>
    navigation(props.source.context, () => sized().map(({ id }) => id), toggle),
  );
  const dimensions = useTerminalDimensions();
  const text = () => props.source.context.theme.surface("dialog").text;

  return (
    <Show
      when={stopped()}
      fallback={
        <>
          <Bar parts={sized()} total={props.source.found.tokens} rest={text().muted} />
          <scrollbox
            ref={attach}
            height={Math.min(lines().length, Math.max(3, dimensions().height - 9))}
            contentOptions={{ minHeight: 0 }}
            horizontalScrollbarOptions={{ visible: false }}
            verticalScrollbarOptions={{ showArrows: false, trackOptions: { foregroundColor: text().muted } }}
          >
            <Index each={lines()}>
              {(line) => (
                <Entry
                  context={props.source.context}
                  line={line()}
                  arrow={arrow(line(), open())}
                  selected={line().group !== undefined && selected() === line().group}
                  frame={frame()}
                  select={() => select(line().group)}
                  toggle={() => toggle(line().group)}
                />
              )}
            </Index>
          </scrollbox>
        </>
      }
    >
      {(state) => (
        <>
          <Show when={state().word}>{(word) => <text fg={colors.yellow}>{word()}</text>}</Show>
          <Reported context={props.source.context} found={props.source.found} />
        </>
      )}
    </Show>
  );
}

function arrow({ group }: Line, open: ReadonlySet<GroupID>) {
  if (!group) return " ";
  if (group === single) return "■";
  return open.has(group) ? "▼" : "▶";
}

function navigation(context: Context, ids: () => GroupID[], toggle: (id: GroupID) => void) {
  const [selected, select] = createSignal<GroupID>();
  let scroll: ScrollBoxRenderable | undefined;
  const move = (by: number) => {
    const list = ids();
    const at = list.findIndex((id) => id === selected());
    const next = list[at === -1 ? 0 : Math.max(0, Math.min(list.length - 1, at + by))];
    select(next);
    scroll?.scrollChildIntoView(next);
  };
  const page = (by: number) => scroll?.scrollBy(by * Math.max(1, scroll.height - 1));
  context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      { bind: "up", run: () => move(-1) },
      { bind: "down", run: () => move(1) },
      { bind: "pageup", run: () => page(-1) },
      { bind: "pagedown", run: () => page(1) },
      {
        bind: "return",
        run: () => {
          const id = selected();
          if (id) toggle(id);
        },
      },
    ],
  }));
  onCleanup(() => (scroll = undefined));
  return { selected, select, attach: (node: ScrollBoxRenderable) => void (scroll = node) };
}

function Entry(props: {
  context: Context;
  line: Line;
  arrow: string;
  selected: boolean;
  frame: string;
  select: () => void;
  toggle: () => void;
}) {
  const [hovered, setHovered] = createSignal(false);
  const text = () => props.context.theme.surface("dialog").text;
  const head = () => props.line.group !== undefined;
  const label = () => {
    const { name } = props.line;
    return name.startsWith("/") ? props.context.ui.format.path(name) : name;
  };
  const figure = () => {
    const { tokens, net, rebuilt } = props.line;
    if (tokens === undefined) return props.frame;
    return `${rebuilt ? "≈" : ""}${number(tokens, net ? "exceptZero" : "auto")}`;
  };
  const ink = () => {
    if (head() && (hovered() || props.selected)) return hover;
    return head() ? text().base : text().muted;
  };
  return (
    <box
      id={props.line.key}
      flexDirection="row"
      height={1}
      paddingRight={1}
      onMouseUp={() => props.toggle()}
      onMouseOver={() => {
        setHovered(true);
        if (head()) props.select();
      }}
      onMouseOut={() => setHovered(false)}
    >
      <text fg={props.line.color ?? text().muted} wrapMode="none" flexShrink={0}>
        {`${props.arrow} `}
      </text>
      <text
        fg={props.line.word ? colors.yellow : ink()}
        wrapMode="none"
        truncate
        flexGrow={1}
        flexShrink={1}
        minWidth={0}
      >
        {props.line.word ?? label()}
      </text>
      <text fg={ink()} wrapMode="none" flexShrink={0}>
        {props.line.word ? "" : ` ${figure()}`}
      </text>
    </box>
  );
}

function Bar(props: { parts: readonly { color: RGBA; tokens?: number }[]; total: number; rest: RGBA }) {
  const [width, setWidth] = createSignal(0);
  const cells = createMemo(() => {
    let sum = 0;
    let drawn = 0;
    return props.parts.map(({ color, tokens = 0 }) => {
      sum += Math.max(0, tokens);
      const end = Math.min(width(), Math.round((sum / props.total) * width()));
      const size = Math.max(0, end - drawn);
      drawn = Math.max(drawn, end);
      return { color, size };
    });
  });
  const left = () => width() - cells().reduce((total, { size }) => total + size, 0);
  return (
    <box
      height={1}
      onSizeChange={function () {
        setWidth(this.width);
      }}
    >
      <text wrapMode="none">
        <For each={cells()}>{(cell) => <span style={{ fg: cell.color }}>{"█".repeat(cell.size)}</span>}</For>
        <span style={{ fg: props.rest }}>{"░".repeat(Math.max(0, left()))}</span>
      </text>
    </box>
  );
}
