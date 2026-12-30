import { homedir } from "node:os";
import { useTerminalDimensions } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack } from "solid-js";
import { runIt } from "../run/runner.ts";
import { Runs } from "../run/strip.tsx";
import { inline } from "./inline.ts";
import { live, required, TAP_GUARD_MS, winnerLabel, type LiveStore, type Receipt } from "./live.ts";
import { DockPreviews } from "./preview.tsx";
import { replies, type Replies } from "./quote.ts";
import { ReturnActions } from "./return.tsx";
import { hasRunner, type Row } from "./rpc.ts";
import {
  Action,
  approvalLabel,
  bold,
  ink,
  Pager,
  paper,
  Prose,
  Rail,
  secondary,
  SidebarQuestions,
  urgencyCue,
  type Context,
} from "./sidebar.tsx";

const place = (dir: string) =>
  dir === homedir() || dir.startsWith(`${homedir()}/`) ? `~${dir.slice(homedir().length)}` : dir;

function DockMeta(props: { context: Context; sessionID: string; row: Row }) {
  const theme = () => props.context.theme;
  const cue = () => urgencyCue(props.row, theme());
  const child = () => props.row.asker !== props.sessionID;

  return (
    <>
      <Show when={props.row.approval && !hasRunner(props.row)}>
        <text fg={theme().text.feedback.error.base} wrapMode="none">
          {approvalLabel(props.row)}
        </text>
      </Show>
      <text fg={cue().fg} wrapMode="none">
        {cue().text}
      </text>
      <Show when={child()}>
        <text fg={secondary(theme())}>{`↳ ${props.row.title}`}</text>
      </Show>
    </>
  );
}

function DockBody(props: { context: Context; row: Row; details: boolean; maxHeight: number }) {
  const theme = () => props.context.theme;
  const lead = createMemo(() => inline(props.row.text));
  const described = createMemo(() => props.row.options.filter((item) => item.description?.trim()));
  return (
    <scrollbox
      maxHeight={props.maxHeight}
      contentOptions={{ minHeight: 0 }}
      horizontalScrollbarOptions={{ visible: false }}
    >
      <text fg={paper(props.row)?.tone ?? ink(theme())} attributes={lead().some((part) => part.bold) ? 0 : bold}>
        <Prose context={props.context} text={lead()} />
      </text>
      <Show when={props.row.terminal}>
        {(term) => (
          <box flexDirection="column" marginTop={1}>
            <text fg={theme().text.feedback.info.base}>{term().command.replaceAll(/^/gmu, () => "$ ")}</text>
            <text fg={secondary(theme())}>{place(term().cwd)}</text>
          </box>
        )}
      </Show>
      <Show when={props.row.secret}>
        <box flexDirection="column" marginTop={1}>
          <text fg={secondary(theme())}>{`Why, in the agent's words: ${props.row.context}`}</text>
          <text fg={theme().text.feedback.info.base}>You enter this in Lab. Never type or paste it here.</text>
        </box>
      </Show>
      <Show when={props.details}>
        <box flexDirection="column" marginTop={1}>
          <text fg={secondary(theme())}>
            <Prose context={props.context} text={props.row.context} />
          </text>
          <For each={described()}>
            {(opt) => (
              <text fg={secondary(theme())}>
                <span style={{ fg: ink(theme()) }}>
                  <Prose context={props.context} text={inline(opt.label, "literal")} />
                </span>
                {" — "}
                <Prose context={props.context} text={opt.description ?? ""} />
              </text>
            )}
          </For>
        </box>
      </Show>
    </scrollbox>
  );
}

function DockChoices(props: {
  context: Context;
  store: LiveStore;
  sessionID: string;
  row: Row;
  maxHeight: number;
  replies: Replies;
}) {
  const rows = () => props.row.options.length * 2 - 1 + (props.row.multiple ? 2 : 0);
  const roomy = () => rows() + props.row.options.length * 2 <= props.maxHeight;
  const busy = () => props.replies.pending() || props.store.busy(props.row.id);
  const picked = () => props.store.picked(props.sessionID, props.row.id);
  return (
    <Show when={props.row.options.length}>
      <scrollbox
        maxHeight={props.maxHeight}
        contentOptions={{ minHeight: 0 }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box flexDirection="column" gap={rows() <= props.maxHeight ? 1 : 0}>
          <For each={props.row.options}>
            {(option) => {
              const chosen = () => picked().includes(option.label);
              const prefix = () => {
                const star = option.recommended ? "★ " : "";
                if (props.row.multiple) return `${chosen() ? "[✓]" : "[ ]"} ${star}`;
                return star;
              };
              return (
                <Action
                  context={props.context}
                  choice={roomy() ? "roomy" : "compact"}
                  prefix={prefix()}
                  label={optionLabel(props.row, option.label)}
                  primary={!props.row.multiple || chosen()}
                  disabled={busy()}
                  run={() =>
                    props.row.multiple
                      ? props.store.togglePick(props.sessionID, props.row.id, option.label)
                      : void props.replies.send(props.row, [option.label])
                  }
                />
              );
            }}
          </For>
          <Show when={props.row.multiple}>
            <Action
              context={props.context}
              label={`Submit (${picked().length})`}
              primary
              disabled={busy() || picked().length === 0}
              run={() => void props.replies.send(props.row)}
            />
          </Show>
        </box>
      </scrollbox>
    </Show>
  );
}

function optionLabel(row: Row, label: string) {
  if (row.secret) return "Open in Lab";
  return row.terminal && label === runIt ? "Open" : inline(label, "literal");
}

const explain = "I'm lost. Load the explain skill and write this up for me to read before anything else.";

type DockProps = { context: Context; store: LiveStore; sessionID: string; row: Row; replies: Replies };

function arming(props: DockProps) {
  const [armedAt, arm] = createSignal<number>();
  const disarm = () => arm(undefined);
  const press = (run: () => void) => {
    const at = armedAt();
    const now = Date.now();
    if (at === undefined) return arm(now);
    if (now - at < TAP_GUARD_MS) return;
    disarm();
    run();
  };
  createEffect(() => {
    if (armedAt() === undefined) return;
    const timer = setTimeout(disarm, 2_000);
    const { keyInput } = props.context.renderer;
    keyInput.prependListener("keypress", disarm);
    keyInput.prependListener("paste", disarm);
    onCleanup(() => {
      clearTimeout(timer);
      keyInput.off("keypress", disarm);
      keyInput.off("paste", disarm);
    });
  });
  return { armed: () => armedAt() !== undefined, disarm, press };
}

function Armed(props: {
  context: Context;
  arm: ReturnType<typeof arming>;
  label: string;
  confirm: string;
  disabled: boolean;
  run: () => void;
}) {
  return (
    <box flexShrink={0} onMouseOut={() => props.arm.disarm()} onMouseScroll={() => props.arm.disarm()}>
      <Action
        context={props.context}
        label={props.arm.armed() ? props.confirm : props.label}
        quiet
        primary={props.arm.armed()}
        tone={props.arm.armed() ? props.context.theme.text.feedback.warning.base : undefined}
        disabled={props.disabled}
        run={() => props.arm.press(props.run)}
      />
    </box>
  );
}

function Dock(props: DockProps) {
  const dimensions = useTerminalDimensions();
  const [details, show] = createSignal(false);
  const height = () => dimensions().height;
  const busy = () => props.replies.pending() || props.store.busy(props.row.id);
  const dismiss = arming(props);
  const lost = arming(props);
  createEffect(
    on(
      [details, busy, () => props.replies.attached(props.row), () => props.store.picked(props.sessionID, props.row.id)],
      () => {
        dismiss.disarm();
        lost.disarm();
      },
    ),
  );

  return (
    <box flexDirection="column" gap={1} paddingY={height() >= 30 ? 1 : 0}>
      <DockBody
        context={props.context}
        row={props.row}
        details={details()}
        maxHeight={Math.max(3, Math.floor((height() - 10) * 0.25))}
      />
      <DockPreviews
        context={props.context}
        row={props.row}
        maxHeight={Math.max(3, Math.floor((height() - 10) * 0.2))}
      />
      <DockChoices
        context={props.context}
        store={props.store}
        sessionID={props.sessionID}
        row={props.row}
        replies={props.replies}
        maxHeight={Math.max(3, Math.floor((height() - 10) * 0.35))}
      />
      <box flexDirection="row" flexWrap="wrap" columnGap={2}>
        <DockMeta context={props.context} sessionID={props.sessionID} row={props.row} />
        <Pager context={props.context} store={props.store} sessionID={props.sessionID} row={props.row} />
        <box flexGrow={1} />
        <box flexDirection="row" flexWrap="wrap" columnGap={3}>
          <Show
            when={
              !props.row.secret && (props.row.context || props.row.options.some((item) => item.description?.trim()))
            }
          >
            <Action
              context={props.context}
              label={details() ? "Details ▴" : "Details ▾"}
              run={() => show((open) => !open)}
            />
          </Show>
          <Show when={!required(props.row)}>
            <Action
              context={props.context}
              label={props.replies.attached(props.row) ? "Cancel reply" : "↩ Reply"}
              disabled={props.replies.pending()}
              run={() => props.replies.reply(props.row)}
            />
          </Show>
          <Show when={!hasRunner(props.row)}>
            <Armed
              context={props.context}
              arm={lost}
              label="Explain"
              confirm="Confirm"
              disabled={busy()}
              run={() => void props.store.answer(props.sessionID, props.row, { text: explain })}
            />
          </Show>
          <Action
            context={props.context}
            label="Hide"
            quiet
            disabled={busy()}
            run={() => props.replies.hide(props.row)}
          />
          <Armed
            context={props.context}
            arm={dismiss}
            label="× Dismiss"
            confirm="× Confirm"
            disabled={busy()}
            run={() => void props.store.dismiss(props.sessionID, props.row)}
          />
        </box>
      </box>
    </box>
  );
}

function receiptSummary(context: Context, receipt: Receipt) {
  if (receipt.kind === "gone") return `${receipt.header} · This question is gone`;
  if (receipt.kind === "lost") {
    const { state, choices, text, why } = receipt.lost;
    const detail = [...(choices ?? []), text, why].filter(Boolean).join(", ");
    return `${receipt.row.header} · Already ${state} by ${receipt.winner}${detail ? `: ${detail}` : ""} · Your action didn't apply`;
  }
  const { row } = receipt;
  const settled = row.settled;
  if (!settled) return `${row.header} · ${row.state}`;
  if (row.secret && settled.by !== "user") return `${row.header} · Closed: ${settled.why ?? "no reason given"}`;
  const detail = settled.why && !hasRunner(row) ? `Dismissed (${settled.why})` : "Dismissed";
  const external = settled.by !== "user" || settled.via === "phone";
  const by = external ? ` by ${winnerLabel(context, settled.by, settled.via)}` : "";
  return `${row.header} · ${detail}${by}`;
}

function ReceiptView(props: { context: Context; store: LiveStore; sessionID: string; receipt: Receipt }) {
  const theme = () => props.context.theme;
  const page = createMemo(() => (props.receipt.kind !== "gone" ? paper(props.receipt.row) : undefined));
  const open = () => props.store.open(props.sessionID);
  const reopenable = () =>
    props.receipt.kind === "closed" && !hasRunner(props.receipt.row) ? props.receipt.row : undefined;

  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={2} paddingLeft={3} paddingRight={2}>
      <text fg={page()?.tone ?? (reopenable() ? secondary(theme()) : theme().text.feedback.warning.base)}>
        {page()?.prefix}
        <Prose context={props.context} text={receiptSummary(props.context, props.receipt)} />
      </text>
      <Show when={reopenable()}>
        {(closedRow) => (
          <Action
            context={props.context}
            label="Reopen"
            primary
            disabled={props.store.busy(closedRow().id)}
            run={() => void props.store.reopen(props.sessionID, closedRow())}
          />
        )}
      </Show>
      <Show when={!reopenable() && open().length}>
        <Action
          context={props.context}
          label={`${open().length} open ›`}
          run={() => props.store.select(props.sessionID)}
        />
      </Show>
      <box flexGrow={1} />
      <Action context={props.context} label="×" quiet run={() => props.store.select(props.sessionID)} />
    </box>
  );
}

function ComposerTop(props: { context: Context; store: LiveStore; sessionID: string }) {
  const actions = createMemo(() => {
    const aside = props.store.open(props.sessionID).find(props.store.aside);
    if (!aside) return [];
    return [
      {
        ...paper(aside),
        label: inline(`Show · ${aside.header}`),
        run: () => props.store.select(props.sessionID, aside.id),
      },
    ];
  });
  const reply = untrack(() => replies(props.context, props.store, props.sessionID));
  const theme = () => props.context.theme;
  const current = createMemo(() => props.store.active(props.sessionID));
  const target = () => {
    const row = current().row;
    return row && reply.attached(row) ? row : undefined;
  };

  return (
    <box ref={reply.attach} flexDirection="column" flexShrink={0}>
      <ReturnActions context={props.context} items={actions()} />
      <Runs context={props.context} store={props.store} sessionID={props.sessionID} />
      <Show when={current().row || current().receipt || reply.stale() || reply.unsent()}>
        <box marginBottom={target() ? 0 : 1} flexShrink={0}>
          <Show when={current().row} keyed>
            {(row) => (
              <Rail
                borderColor={paper(row)?.tone ?? secondary(theme())}
                backgroundColor={theme().background.raised.base}
              >
                <Dock
                  context={props.context}
                  store={props.store}
                  sessionID={props.sessionID}
                  row={row}
                  replies={reply}
                />
              </Rail>
            )}
          </Show>
          <Show when={current().receipt} keyed>
            {(receipt) => (
              <ReceiptView context={props.context} store={props.store} sessionID={props.sessionID} receipt={receipt} />
            )}
          </Show>
          <Show when={reply.unsent()}>
            {(draft) => (
              <box paddingLeft={3}>
                <Action
                  context={props.context}
                  label={inline(`View unsent reply · ${draft().header}`)}
                  run={() => reply.recover(draft())}
                />
              </box>
            )}
          </Show>
          <Show when={reply.stale()}>
            {(stale) => (
              <text fg={theme().text.feedback.warning.base}>
                {"   "}
                <Prose context={props.context} text={stale().header} />
                {" closed. Copy or clear your unsent reply."}
              </text>
            )}
          </Show>
          <Show when={!target() && !reply.stale() && !current().row?.secret && reply.waiting()[0]}>
            {(row) => (
              <box paddingLeft={3}>
                <Action
                  context={props.context}
                  {...paper(row())}
                  label={inline(`Reply before chat · ${row().header}`)}
                  run={() => props.store.select(props.sessionID, row().id)}
                />
              </box>
            )}
          </Show>
        </box>
      </Show>
    </box>
  );
}

export function mount(context: Context) {
  const store = live(context);
  const stopSidebar = context.ui.slot({
    append: "sidebar.content",
    render: (input) => <SidebarQuestions context={context} store={store} sessionID={input.sessionID} />,
  });
  const stopComposer = context.ui.slot({
    append: "session.composer.top",
    render: (input) => <ComposerTop context={context} store={store} sessionID={input.sessionID} />,
  });
  return () => {
    stopComposer();
    stopSidebar();
    store.dispose();
  };
}
