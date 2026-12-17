import type { Renderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { formatOutcome, live, winnerLabel, type LiveStore, type Receipt } from "./live.ts";
import { findEditor, formatQuote, hasQuote, insertQuote, refKey, removeQuote } from "./quote.ts";
import type { Row } from "./rpc.ts";
import {
  Action,
  approvalLabel,
  bodyLines,
  bold,
  optionText,
  Pager,
  Rail,
  SidebarQuestions,
  urgencyCue,
  type Context,
} from "./sidebar.tsx";

function DockMeta(props: {
  context: Context;
  store: LiveStore;
  sessionID: string;
  row: Row;
  details: boolean;
  onToggle: () => void;
}) {
  const theme = () => props.context.theme;
  const cue = () => urgencyCue(props.row, theme());
  const child = () => props.row.asker !== props.sessionID;

  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <Pager context={props.context} store={props.store} sessionID={props.sessionID} row={props.row} />
      <text fg={theme().text.base} wrapMode="none">
        {props.row.header}
      </text>
      <Show when={child()}>
        <text fg={theme().text.muted} wrapMode="none">
          {props.row.title}
        </text>
      </Show>
      <Show when={props.row.approval}>
        <text fg={theme().text.feedback.error.base} attributes={bold} wrapMode="none">
          {approvalLabel(props.row)}
        </text>
      </Show>
      <Show when={props.row.terminal}>
        <text fg={theme().text.feedback.info.base} wrapMode="none">
          ▸ Terminal
        </text>
      </Show>
      <text fg={cue().fg} wrapMode="none">
        {cue().text}
      </text>
      <box flexGrow={1} />
      <Action context={props.context} label={props.details ? "Context ▴" : "Context ▾"} run={props.onToggle} />
    </box>
  );
}

function DockBody(props: { context: Context; row: Row; details: boolean; maxHeight: number; width: number }) {
  const theme = () => props.context.theme;
  const described = createMemo(() => props.row.options.filter((item) => item.description?.trim()));
  const overflows = createMemo(() => bodyLines(props.row, props.details, props.width) > props.maxHeight);
  const content = () => (
    <box flexDirection="column">
      <text fg={theme().text.base} attributes={bold}>
        {props.row.text}
      </text>
      <Show when={props.row.terminal}>
        {(term) => (
          <box flexDirection="column" marginTop={1}>
            <text fg={theme().text.feedback.info.base}>{`$ ${term().command}`}</text>
            <text fg={theme().text.muted}>{`in ${term().cwd}`}</text>
          </box>
        )}
      </Show>
      <Show when={props.details}>
        <box flexDirection="column" marginTop={1}>
          <text fg={theme().text.muted}>{props.row.context}</text>
          <For each={described()}>
            {(opt) => (
              <text fg={theme().text.muted}>
                <span style={{ fg: theme().text.base }}>{opt.label}</span>
                {` — ${opt.description ?? ""}`}
              </text>
            )}
          </For>
        </box>
      </Show>
    </box>
  );
  return (
    <Show when={overflows()} fallback={content()}>
      <scrollbox height={props.maxHeight} flexShrink={0} horizontalScrollbarOptions={{ visible: false }}>
        {content()}
      </scrollbox>
    </Show>
  );
}

function DockChoices(props: {
  context: Context;
  store: LiveStore;
  sessionID: string;
  row: Row;
  picked: readonly string[];
  onTogglePick: (label: string) => void;
}) {
  const busy = () => props.store.busy(props.row.id);
  const submit = () => {
    if (props.picked.length) void props.store.answer(props.sessionID, props.row, props.picked);
  };
  return (
    <Show when={props.row.options.length}>
      <box flexDirection="row" flexWrap="wrap" columnGap={3}>
        <For each={props.row.options}>
          {(option) => {
            const chosen = () => props.picked.includes(option.label);
            return (
              <Action
                context={props.context}
                label={optionText(option, props.row.multiple ? chosen() : undefined)}
                primary={!props.row.multiple || chosen()}
                disabled={busy()}
                run={() =>
                  props.row.multiple
                    ? props.onTogglePick(option.label)
                    : void props.store.answer(props.sessionID, props.row, [option.label])
                }
              />
            );
          }}
        </For>
        <Show when={props.row.multiple}>
          <Action
            context={props.context}
            label={`Submit (${props.picked.length})`}
            primary
            disabled={busy() || props.picked.length === 0}
            run={submit}
          />
        </Show>
      </box>
    </Show>
  );
}

function Dock(props: {
  context: Context;
  store: LiveStore;
  sessionID: string;
  row: Row;
  quoted: boolean;
  onQuote: (row: Row) => void;
}) {
  const dimensions = useTerminalDimensions();
  const [details, show] = createSignal(false);
  const [picked, setPicked] = createSignal<string[]>([]);
  createEffect(
    on(
      () => props.row.id,
      () => {
        show(false);
        setPicked([]);
      },
      { defer: true },
    ),
  );
  const theme = () => props.context.theme;
  const bodyMax = () => Math.max(3, Math.floor(dimensions().height * 0.28));
  const bodyWidth = () => {
    const total = dimensions().width;
    return Math.max(24, total > 120 ? total - 50 : total - 10);
  };
  const togglePick = (label: string) => {
    setPicked((list) => (list.includes(label) ? list.filter((item) => item !== label) : [...list, label]));
  };

  return (
    <box flexDirection="column">
      <DockMeta
        context={props.context}
        store={props.store}
        sessionID={props.sessionID}
        row={props.row}
        details={details()}
        onToggle={() => show((open) => !open)}
      />
      <DockBody context={props.context} row={props.row} details={details()} maxHeight={bodyMax()} width={bodyWidth()} />
      <box flexDirection="row" flexWrap="wrap" columnGap={2}>
        <DockChoices
          context={props.context}
          store={props.store}
          sessionID={props.sessionID}
          row={props.row}
          picked={picked()}
          onTogglePick={togglePick}
        />
        <box flexGrow={1} />
        <box flexDirection="row" gap={3}>
          <Action
            context={props.context}
            label={props.quoted ? "↩ Quoted ×" : "↩ Reply"}
            tone={props.quoted ? theme().hue.accent[200] : undefined}
            run={() => props.onQuote(props.row)}
          />
          <Action
            context={props.context}
            label="× Dismiss"
            quiet
            disabled={props.store.busy(props.row.id)}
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
    const detail = formatOutcome(receipt.lost, receipt.lost.state);
    const verb = receipt.lost.state === "closed" ? "closed" : "answered";
    return `${receipt.row.header} · Already ${verb} by ${receipt.winner} (${detail}) · Your answer didn't land`;
  }
  const { row } = receipt;
  const settled = row.settled;
  if (!settled) return `${row.header} · ${row.state}`;
  const detail = formatOutcome(settled, row.state);
  const external = settled.by !== "user" || settled.via === "phone";
  const by = external ? ` by ${winnerLabel(context, settled.by, settled.via)}` : "";
  return `${row.header} · ${detail}${by}`;
}

function ReceiptView(props: { context: Context; store: LiveStore; sessionID: string; receipt: Receipt }) {
  const theme = () => props.context.theme;
  const open = () => props.store.open(props.sessionID);
  const reopenable = () =>
    props.receipt.kind === "settled" && props.receipt.row.state === "closed" ? props.receipt.row : undefined;

  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <text fg={theme().hue.accent[200]} attributes={bold} wrapMode="none">
        ?
      </text>
      <text fg={theme().text.base}>{receiptSummary(props.context, props.receipt)}</text>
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
      <Show when={open().length}>
        <Action
          context={props.context}
          label={`${open().length} open ›`}
          run={() => props.store.select(props.sessionID, open()[0]?.id)}
        />
      </Show>
      <box flexGrow={1} />
      <Action context={props.context} label="×" quiet run={() => props.store.select(props.sessionID, undefined)} />
    </box>
  );
}

function createDraftQuoter(source: {
  readonly context: () => Context;
  readonly store: () => LiveStore;
  readonly sessionID: () => string;
}) {
  let anchor: Renderable | undefined;
  const [draft, setDraft] = createSignal("");
  const used = new Map<string, string>();

  const sync = () => {
    const editor = findEditor(anchor);
    const next = editor ? editor.plainText : "";
    if (next !== draft()) setDraft(next);
    if (!next) used.clear();
  };

  const attach = (node: Renderable) => {
    anchor = node;
    node.onLifecyclePass = sync;
    const renderer = source.context().renderer;
    renderer.registerLifecyclePass(node);
    onCleanup(() => {
      node.onLifecyclePass = null;
      renderer.unregisterLifecyclePass(node);
      if (anchor === node) anchor = undefined;
    });
  };

  const lineFor = (row: Row) => {
    const key = refKey(row);
    const existing = used.get(key);
    if (existing && hasQuote(draft(), existing)) return existing;
    return formatQuote(row, { sessionID: source.sessionID(), rows: source.store().rows(source.sessionID()), used });
  };

  const isQuoted = (row: Row) => {
    const existing = used.get(refKey(row));
    const text = draft();
    if (existing && hasQuote(text, existing)) return true;
    return hasQuote(
      text,
      formatQuote(row, { sessionID: source.sessionID(), rows: source.store().rows(source.sessionID()) }),
    );
  };

  const toggle = (row: Row) => {
    const ctx = source.context();
    const route = ctx.ui.router.current();
    if (route.type !== "session" || route.sessionID !== source.sessionID()) return;
    const editor = findEditor(anchor);
    if (!editor) {
      ctx.ui.toast.show({ message: "Normal chat input is not active", variant: "warning" });
      return;
    }
    const key = refKey(row);
    const line = lineFor(row);
    if (hasQuote(editor.plainText, line)) {
      removeQuote(editor, line);
      used.delete(key);
    } else {
      used.set(key, line);
      insertQuote(editor, line);
    }
    setDraft(editor.plainText);
  };

  return { attach, isQuoted, toggle };
}

function ComposerTop(props: { context: Context; store: LiveStore; sessionID: string }) {
  const quoter = createDraftQuoter({
    context: () => props.context,
    store: () => props.store,
    sessionID: () => props.sessionID,
  });
  const theme = () => props.context.theme;
  const current = createMemo(() => props.store.active(props.sessionID));

  return (
    <box ref={(node) => quoter.attach(node)} flexDirection="column" flexShrink={0}>
      <Show when={current().row || current().receipt}>
        <box marginBottom={1} flexShrink={0}>
          <Rail borderColor={theme().hue.accent[300]} backgroundColor={theme().background.raised.base}>
            <Show
              when={current().row}
              fallback={
                <Show when={current().receipt}>
                  {(receipt) => (
                    <ReceiptView
                      context={props.context}
                      store={props.store}
                      sessionID={props.sessionID}
                      receipt={receipt()}
                    />
                  )}
                </Show>
              }
            >
              {(row) => (
                <Dock
                  context={props.context}
                  store={props.store}
                  sessionID={props.sessionID}
                  row={row()}
                  quoted={quoter.isQuoted(row())}
                  onQuote={quoter.toggle}
                />
              )}
            </Show>
          </Rail>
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
