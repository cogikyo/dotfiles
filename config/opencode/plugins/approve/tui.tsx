import { Plugin } from "@opencode/plugin/tui";
import { Schema } from "effect";
import { createMemo, For } from "solid-js";
import { Waiting, words, type Flag } from "./record.ts";

type Context = Plugin.Context;

const border = {
  topLeft: "",
  bottomLeft: "",
  vertical: "┃",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
};

export default Plugin.define({
  id: "approve",
  setup(context) {
    return context.ui.slot({
      append: "session.composer.top",
      render: (input) => <Dock context={context} sessionID={input.sessionID} />,
    });
  },
});

function Dock(props: { context: Context; sessionID: string }) {
  const cards = createMemo(() => {
    const last = props.context.data.session.message.list(props.sessionID).findLast((item) => item.type === "assistant");
    if (last?.type !== "assistant") return [];
    return last.content.flatMap((part) =>
      part.type === "tool" &&
      part.name === "approve" &&
      part.state.status === "running" &&
      Schema.is(Waiting)(part.state.metadata)
        ? [part.state.metadata]
        : [],
    );
  });
  return <For each={cards()}>{(card) => <Card context={props.context} card={card} />}</For>;
}

function Card(props: { context: Context; card: Waiting }) {
  const theme = () => props.context.theme;
  const warning = () => theme().text.feedback.warning.base;
  return (
    <box marginBottom={1} border={["left"]} borderColor={warning()} customBorderChars={border} flexShrink={0}>
      <box
        width="100%"
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={2}
        paddingRight={1}
        backgroundColor={theme().background.raised.base}
        flexDirection="column"
      >
        <text fg={theme().text.base} wrapMode="word">
          <b>Waiting for your passkey on your phone</b>
          <span style={{ fg: theme().text.muted }}>{` · expires ${clock(props.card.expires)}`}</span>
        </text>
        <text fg={theme().text.base} wrapMode="word">{`$ ${props.card.argv.map(quote).join(" ")}`}</text>
        <text fg={theme().text.muted} wrapMode="word">{`runs ${props.card.exe}`}</text>
        <For each={props.card.flags}>
          {(flag) => <text fg={warning()} wrapMode="word">{`! ${explain(flag, props.card.argv)}`}</text>}
        </For>
      </box>
    </box>
  );
}

function explain(flag: Flag, argv: readonly string[]) {
  const detail = flag.path ?? flag.name ?? argv[flag.arg];
  return `${words[flag.kind] ?? flag.kind}${detail ? ` (${detail})` : ""}`;
}

function quote(token: string) {
  return /^[\w@%+=:,./-]+$/u.test(token) ? token : `'${token.replaceAll("'", `'\\''`)}'`;
}

function clock(seconds: number) {
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
