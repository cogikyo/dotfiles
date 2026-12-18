import type { Renderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { live, winnerLabel, type LiveStore, type Receipt } from "./live.ts";
import { findEditor, formatQuote, hasQuote, insertQuote, refKey, removeQuote } from "./quote.ts";
import type { Row } from "./rpc.ts";
import {
  Action,
  approvalLabel,
  bodyLines,
  Pager,
  Rail,
  secondary,
  SidebarQuestions,
  urgencyCue,
  type Context,
} from "./sidebar.tsx";

function DockMeta(props: { context: Context; sessionID: string; row: Row }) {
  const theme = () => props.context.theme;
  const cue = () => urgencyCue(props.row, theme());
  const child = () => props.row.asker !== props.sessionID;

  return (
    <>
      <Show when={props.row.approval}>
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

function DockBody(props: { context: Context; row: Row; details: boolean; maxHeight: number; width: number }) {
  const theme = () => props.context.theme;
  const described = createMemo(() => props.row.options.filter((item) => item.description?.trim()));
  const overflows = createMemo(() => bodyLines(props.row, props.details, props.width) > props.maxHeight);
  const content = () => (
    <box flexDirection="column">
      <text fg={theme().text.base}>{props.row.text}</text>
      <Show when={props.row.terminal}>
        {(term) => (
          <box flexDirection="column" marginTop={1}>
            <text fg={theme().text.feedback.info.base}>{`$ ${term().command}`}</text>
            <text fg={secondary(theme())}>{`in ${term().cwd}`}</text>
          </box>
        )}
      </Show>
      <Show when={props.details}>
        <box flexDirection="column" marginTop={1}>
          <text fg={secondary(theme())}>{props.row.context}</text>
          <For each={described()}>
            {(opt) => (
              <text fg={secondary(theme())}>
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

function DockChoices(props: { context: Context; store: LiveStore; sessionID: string; row: Row }) {
  const busy = () => props.store.busy(props.row.id);
  const picked = () => props.store.picked(props.sessionID);
  const submit = () => {
    if (picked().length) void props.store.answer(props.sessionID, props.row, picked());
  };
  return (
    <Show when={props.row.options.length}>
      <box flexDirection="row" flexWrap="wrap" columnGap={3}>
        <For each={props.row.options}>
          {(option) => {
            const chosen = () => picked().includes(option.label);
            const prefix = () => {
              const star = option.recommended && !option.label.includes("Recommended") ? "★ " : "";
              if (props.row.multiple) return `${chosen() ? "[✓]" : "[ ]"} ${star}`;
              return star || (props.row.options.length > 1 ? "· " : "");
            };
            return (
              <Action
                context={props.context}
                prefix={prefix()}
                label={option.label}
                primary={!props.row.multiple || chosen()}
                tone={props.context.theme.hue.accent[200]}
                disabled={busy()}
                run={() =>
                  props.row.multiple
                    ? props.store.togglePick(props.sessionID, props.row.id, option.label)
                    : void props.store.answer(props.sessionID, props.row, [option.label])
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
            tone={props.context.theme.hue.accent[200]}
            disabled={busy() || picked().length === 0}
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
  const theme = () => props.context.theme;
  const bodyMax = () => Math.max(3, Math.floor(dimensions().height * 0.28));
  const bodyWidth = () => {
    const total = dimensions().width;
    return Math.max(24, total > 120 ? total - 50 : total - 10);
  };

  return (
    <box flexDirection="column">
      <DockBody context={props.context} row={props.row} details={details()} maxHeight={bodyMax()} width={bodyWidth()} />
      <box flexDirection="row" flexWrap="wrap" columnGap={2}>
        <DockChoices context={props.context} store={props.store} sessionID={props.sessionID} row={props.row} />
        <box flexGrow={1} />
        <Pager context={props.context} store={props.store} sessionID={props.sessionID} row={props.row} />
      </box>
      <box flexDirection="row" flexWrap="wrap" columnGap={2}>
        <DockMeta context={props.context} sessionID={props.sessionID} row={props.row} />
        <box flexGrow={1} />
        <box flexDirection="row" gap={3}>
          <Action
            context={props.context}
            label={details() ? "Details ▴" : "Details ▾"}
            run={() => show((open) => !open)}
          />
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
    const { state, choices, text, why } = receipt.lost;
    const detail = [...(choices ?? []), text, why].filter(Boolean).join(", ");
    return `${receipt.row.header} · Already ${state} by ${receipt.winner}${detail ? `: ${detail}` : ""} · Your action didn't apply`;
  }
  const { row } = receipt;
  const settled = row.settled;
  if (!settled) return `${row.header} · ${row.state}`;
  const detail = settled.why ? `Dismissed (${settled.why})` : "Dismissed";
  const external = settled.by !== "user" || settled.via === "phone";
  const by = external ? ` by ${winnerLabel(context, settled.by, settled.via)}` : "";
  return `${row.header} · ${detail}${by}`;
}

function ReceiptView(props: { context: Context; store: LiveStore; sessionID: string; receipt: Receipt }) {
  const theme = () => props.context.theme;
  const open = () => props.store.open(props.sessionID);
  const reopenable = () => (props.receipt.kind === "closed" ? props.receipt.row : undefined);

  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <text fg={reopenable() ? secondary(theme()) : theme().text.feedback.warning.base}>
        {receiptSummary(props.context, props.receipt)}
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
            <Show when={current().row} keyed>
              {(row) => (
                <Dock
                  context={props.context}
                  store={props.store}
                  sessionID={props.sessionID}
                  row={row}
                  quoted={quoter.isQuoted(row)}
                  onQuote={quoter.toggle}
                />
              )}
            </Show>
            <Show when={current().receipt} keyed>
              {(receipt) => (
                <ReceiptView
                  context={props.context}
                  store={props.store}
                  sessionID={props.sessionID}
                  receipt={receipt}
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
