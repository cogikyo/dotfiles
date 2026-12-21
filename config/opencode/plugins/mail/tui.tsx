import type { RGBA } from "@opentui/core";
import { Plugin } from "@opencode/plugin/tui";
import { createMemo, createSignal, For, Show } from "solid-js";
import { hover, Section, spinner } from "../context/section.tsx";
import { activeForm } from "../question/native.ts";
import { formKind } from "../sessions/pending.ts";
import { attention, requestMarks, timeAgo } from "../sessions/rows.tsx";
import { tag } from "../sessions/tags.ts";
import { colors } from "../statusline/palette.ts";
import { live } from "./live.ts";
import { envelope, glyphs, type Ledger, mailable, open, type Open, plain } from "./mail.ts";
import { api } from "./rpc.ts";

type Context = Plugin.Context;
type Item = Open & { uncertain: boolean };
type Peer = { id: string; name: string; items: Item[] };

const idle = "\u{f03e6}";

function group(ledger: Ledger): Peer[] {
  const uncertain = new Set(
    [...ledger.received, ...ledger.sent].filter((letter) => letter.status === "ambiguous").map(({ mail }) => mail.id),
  );
  const found = new Map<string, Peer>();
  for (const item of open(ledger)) {
    const id = item.mail.automation?.id ?? item.peer;
    const peer = found.get(id) ?? { id, name: item.name, items: [] };
    peer.items.push({ ...item, uncertain: uncertain.has(item.mail.id) });
    found.set(id, peer);
  }
  return [...found.values()];
}

function sidebar(context: Context, props: { sessionID: string }) {
  const data = context.data.session;
  const ledger = live(context, (signal) => {
    const root = data.get(props.sessionID);
    if (!root || root.parentID || tag(root.title)?.flags.includes("refusals")) return;
    return context.client.rpc(api).ledger({ sessionID: root.id }, { location: root.location, signal });
  });
  const list = createMemo(() => {
    const current = ledger();
    return current ? group(current) : [];
  });
  const detail = createMemo(() => {
    const unread = list().flatMap((peer) => peer.items.filter((item) => item.state === "unread"));
    const urgent = unread.filter((item) => item.mail.urgent).length;
    if (!unread.length) return String(list().length);
    return `${unread.length} unread${urgent ? ` · ${urgent} urgent` : ""}`;
  });
  const frame = spinner(createMemo(() => list().some((peer) => data.status(peer.id) === "running")));

  return (
    <Show when={list().length}>
      <Section context={context} title="Mail" detail={detail()}>
        <For each={list()}>{(peer) => <Group context={context} peer={peer} frame={frame()} />}</For>
      </Section>
    </Show>
  );
}

function warning(context: Context, props: { sessionID: string }) {
  const data = context.data.session;
  const conflict = live(context, (signal) => {
    if (context.keymap.mode.current() !== "form") return;
    const route = context.ui.router.current();
    if (route.type !== "session" || route.sessionID !== props.sessionID) return;
    const root = data.get(props.sessionID);
    if (!root || !mailable(root)) return;
    const first = activeForm(data.form, root.id);
    if (
      !first ||
      first.sessionID !== root.id ||
      (first.location && first.location.directory !== root.location.directory)
    )
      return;
    const kind = formKind(first);
    if (kind === "question" || kind === "permission") return;
    const formID = first.id;
    return context.client
      .rpc(api)
      .status({ rootIDs: [root.id] }, { location: root.location, signal })
      .then(
        ({ counts, conflicts }) =>
          counts.some((row) => row.sessionID === root.id && row.urgent > 0) &&
          conflicts.some((row) => row.sessionID === root.id && row.formID === formID),
      );
  });
  return (
    <Show when={conflict()}>
      <box paddingLeft={3} flexShrink={0}>
        <text fg={colors.yellow}>Urgent mail may conflict with this decision.</text>
      </box>
    </Show>
  );
}

function Group(props: { context: Context; peer: Peer; frame: string }) {
  const theme = () => props.context.theme.text;
  const notice = () => props.peer.items[0].mail.automation;
  const session = () => (notice() ? undefined : props.context.data.session.get(props.peer.id));
  const name = () => {
    const found = session();
    return found ? plain(found) : props.peer.name;
  };
  const closed = () => !!tag(session()?.title)?.state;
  const state = () => !notice() && attention(props.context, props.peer.id);
  const running = () => !notice() && props.context.data.session.status(props.peer.id) === "running";
  const icon = () => {
    const kind = state();
    if (kind) return requestMarks[kind].glyph;
    return running() ? props.frame : idle;
  };
  const tone = () => {
    if (state()) return colors.yellow;
    return running() ? colors.green : theme().muted;
  };
  const go = () => props.context.ui.router.navigate({ type: "session", sessionID: props.peer.id });
  const look = (item: Item) => {
    const glyph = glyphs[item.mail.kind];
    const urgent = item.mail.urgent ? colors.red : undefined;
    if (item.uncertain) {
      return {
        icon: `  ${item.state === "waiting" ? "→ " : ""}${glyph}`,
        tone: urgent ?? colors.pink,
        detail: "Delivery?",
        mark: colors.yellow,
      };
    }
    switch (item.state) {
      case "unread":
        return { icon: `  ${glyph}`, tone: urgent ?? colors.pink, detail: timeAgo(item.mail.sent) };
      case "owed":
        return { icon: `  ${glyph}`, tone: urgent ?? colors.yellow, detail: timeAgo(item.mail.sent) };
      case "waiting":
        return { icon: `  → ${glyph}`, tone: theme().muted, detail: envelope.closed, mark: urgent ?? colors.pink };
      case "asked":
        return { icon: `  → ${glyph}`, tone: theme().muted, detail: envelope.open };
    }
  };

  return (
    <box flexDirection="column">
      <Line
        context={props.context}
        icon={icon()}
        tone={tone()}
        text={name()}
        ink={closed() ? theme().muted : theme().base}
        onClick={notice() ? undefined : go}
      />
      <For each={props.peer.items}>
        {(item) => (
          <Line context={props.context} text={item.mail.subject} onClick={notice() ? undefined : go} {...look(item)} />
        )}
      </For>
    </box>
  );
}

function Line(props: {
  context: Context;
  icon: string;
  tone: RGBA;
  text: string;
  ink?: RGBA;
  detail?: string;
  mark?: RGBA;
  onClick?: () => void;
}) {
  const [hovered, setHovered] = createSignal(false);
  const [room, setRoom] = createSignal<number>();
  const theme = () => props.context.theme.text;
  const shown = () => {
    const max = room();
    return max === undefined || props.text.length <= max ? props.text : `${props.text.slice(0, Math.max(0, max - 1))}…`;
  };

  return (
    <box
      flexDirection="row"
      onMouseUp={() => props.onClick?.()}
      onMouseOver={() => setHovered(!!props.onClick)}
      onMouseOut={() => setHovered(false)}
    >
      <text fg={props.tone} wrapMode="none" flexShrink={0}>{`${props.icon} `}</text>
      <box
        flexGrow={1}
        flexShrink={1}
        minWidth={0}
        onSizeChange={function () {
          setRoom(this.width);
        }}
      >
        <text fg={hovered() ? hover : (props.ink ?? theme().muted)} wrapMode="none">
          {shown()}
        </text>
      </box>
      <Show when={props.detail}>
        <text fg={props.mark ?? theme().muted} wrapMode="none" flexShrink={0}>{` ${props.detail}`}</text>
      </Show>
    </box>
  );
}

export default Plugin.define({
  id: "mail",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => sidebar(context, props),
    });
    context.ui.slot({
      append: "session.composer.top",
      render: (props) => warning(context, props),
    });
  },
});
