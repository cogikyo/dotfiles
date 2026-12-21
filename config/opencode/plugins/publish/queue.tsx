import type { Plugin } from "@opencode/plugin/tui";
import type { ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { batch, createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, untrack } from "solid-js";
import { activeForm, showForm } from "../question/native.ts";
import { active, api, type Row } from "./rpc.ts";

type Context = Plugin.Context;

function reviewable(context: Context, row: Row) {
  if (row.state !== "review" || !row.formID) return false;
  const { session } = context.data;
  const owner = session.get(row.sessionID);
  if (owner?.id !== row.sessionID || owner.parentID || session.status(row.sessionID) !== "idle") return false;
  if ([row.sessionID, ...session.family(row.sessionID)].some((id) => session.permission.list(id)?.length)) return false;
  const form = activeForm(session.form, row.sessionID, row.formID);
  return (
    form?.sessionID === row.sessionID &&
    form.id === row.formID &&
    form.metadata?.kind === "publish" &&
    form.fields.some(
      (field) =>
        field.type === "string" &&
        field.title === "Deploy" &&
        field.description?.startsWith(`${row.target}\n\n`) &&
        field.options?.some((option) => option.value === `deploy:${form.id}`),
    )
  );
}

function watch(context: Context) {
  const rpc = context.client.rpc(api);
  const [snapshot, setSnapshot] = createSignal<Awaited<ReturnType<typeof rpc.list>> | null>();
  const [request, setRequest] = createSignal<AbortController>();
  const load = async (review?: Row) => {
    untrack(request)?.abort();
    const current = new AbortController();
    setRequest(current);
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(5000)]);
    const result = await rpc.list({}, { signal }).catch(() => null);
    if (current.signal.aborted) return;
    batch(() => {
      setSnapshot(result?.releases ? result : null);
      setRequest(undefined);
    });
    if (!review) return;
    const fresh = result?.releases?.find((row) => row.id === review.id);
    if (
      fresh?.sessionID !== review.sessionID ||
      !fresh.formID ||
      fresh.formID !== review.formID ||
      fresh.target !== review.target ||
      !reviewable(context, fresh)
    )
      return;
    showForm(context.data.session.form, fresh.formID);
    context.ui.dialog.clear();
    context.ui.router.navigate({ type: "session", sessionID: fresh.sessionID });
  };
  const refresh = () => void load();
  const watched = [
    `rpc.${api.id}.changed`,
    "server.connected",
    "plugin.updated",
    "session.renamed",
    "session.deleted",
  ] as const;
  const stop = watched.map((event) => context.data.on(event, refresh));
  const timer = setInterval(refresh, 60_000);
  onCleanup(() => {
    request()?.abort();
    stop.forEach((off) => off());
    clearInterval(timer);
  });
  refresh();
  const review = (row: Row) => {
    if (!request() && reviewable(context, row)) void load(row);
  };
  return { snapshot, refresh, review, refreshing: () => !!request() };
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds ? `${seconds}s` : "<1s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const interrupted = {
  cancelled: "Form closed without a decision",
  reload: "Interrupted by reload",
  session: "Review interrupted",
  unknown: "Outcome unconfirmed",
  unused: "Approval unused",
  failed: "Technical failure",
};

function next(row: Row, holder?: string) {
  switch (row.state) {
    case "registering":
      return "Session finishing its turn";
    case "queued":
      return holder ? `Queued behind ${holder}` : "Queued for the local plugin slot";
    case "opening":
      return "Opening review · wait for confirmation";
    case "review":
      return "Can’t confirm the review here · check the session";
    case "settling":
      return "Verifying the response · wait for confirmation";
    case "answered":
      return row.local ? "Approved · waiting for the owner to land" : "Approved · check the deployment result";
    case "landing":
      return "Landing · wait for verification";
    case "landed":
      return "Landed";
    case "held":
      return "Not now · leave set aside";
    case "changes":
      return "Changes requested · owner to revise";
    case "stale":
      return "Refs changed · owner must check revisions before a new review";
    case "interrupted":
      return `${interrupted[row.reason && row.reason !== "refs" ? row.reason : "unknown"]} · check the session`;
  }
}

function Entry(props: {
  context: Context;
  row: Row;
  holder?: string;
  selected: boolean;
  refreshing: boolean;
  now: number;
  review: () => void;
}) {
  const text = () => props.context.theme.surface("dialog").text;
  const available = createMemo(() => reviewable(props.context, props.row));
  const elapsed = () =>
    active(props.row)
      ? duration(props.now - props.row.startedAt)
      : `Took ${duration(props.row.updatedAt - props.row.startedAt)}`;
  const status = () => (available() ? "Checking review…" : next(props.row, props.holder));
  return (
    <box id={props.row.id} flexDirection="row" flexShrink={0}>
      <text fg={text().action.primary.selected} flexShrink={0}>
        {props.selected ? "› " : "  "}
      </text>
      <box flexGrow={1} flexShrink={1} minWidth={0}>
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={text().base} flexShrink={1}>
            {props.row.title}
          </text>
          <text fg={text().muted} flexShrink={0}>
            {elapsed()}
          </text>
        </box>
        <text fg={text().muted}>{props.row.target}</text>
        <Show when={available() && !props.refreshing} fallback={<text fg={text().base}>{status()}</text>}>
          <text
            fg={text().action.primary.selected}
            onMouseUp={() => {
              if (!props.context.renderer.getSelection()?.getSelectedText()) props.review();
            }}
          >
            {props.selected ? "Review in session  ↵" : "Review in session"}
          </text>
        </Show>
      </box>
    </box>
  );
}

function navigation(context: Context, queue: ReturnType<typeof watch>) {
  const rows = () => queue.snapshot()?.releases ?? [];
  const [selected, select] = createSignal<string>();
  const index = createMemo(() =>
    Math.max(
      0,
      rows().findIndex((row) => row.id === selected()),
    ),
  );
  let scroll: ScrollBoxRenderable | undefined;
  const move = (by: number) => {
    const row = rows()[Math.max(0, Math.min(rows().length - 1, index() + by))];
    if (!row) return;
    select(row.id);
    scroll?.scrollChildIntoView(row.id);
  };
  const follow = () => {
    const box = scroll;
    if (!box) return;
    const visible = box.getChildren().filter((node) => node.y < box.y + box.height && node.y + node.height > box.y);
    const full = visible.filter((node) => node.y >= box.y && node.y + node.height <= box.y + box.height);
    const choices = full.length ? full : visible;
    if (!choices.some((node) => node.id === rows()[index()]?.id)) select(choices[0]?.id);
  };
  const open = () => {
    const row = rows()[index()];
    const node = row && scroll?.findDescendantById(row.id);
    if (!node || !scroll) return;
    if (node.y + node.height <= scroll.y || node.y + node.height > scroll.y + scroll.height) return move(0);
    queue.review(row);
  };
  context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      { bind: "up", run: () => move(-1) },
      { bind: "down", run: () => move(1) },
      { bind: "home", run: () => move(-rows().length) },
      { bind: "end", run: () => move(rows().length) },
      { bind: "pageup", run: () => scroll?.scrollBy(-Math.max(1, scroll.height - 1)) },
      { bind: "pagedown", run: () => scroll?.scrollBy(Math.max(1, scroll.height - 1)) },
      { bind: "return", run: open },
      { bind: "r", run: queue.refresh },
    ],
  }));
  return {
    rows,
    index,
    scrolled: () => scroll?.afterLayout(follow),
    attach: (node: ScrollBoxRenderable) => {
      scroll = node;
      onMount(() => move(0));
      createEffect(() => {
        const id = selected();
        const child = id && node.findDescendantById(id);
        if (child) onCleanup(node.anchor(child));
      });
      onCleanup(() => (scroll = undefined));
    },
  };
}

function dialog(context: Context) {
  const queue = watch(context);
  const { snapshot, review } = queue;
  const { rows, index, scrolled, attach } = navigation(context, queue);
  const dimensions = useTerminalDimensions();
  const text = () => context.theme.surface("dialog").text;
  const summary = () => {
    const result = snapshot();
    if (result === undefined) return "Loading releases…";
    if (result === null) return "Queue unavailable · r to retry";
    if (result.omitted) return `${result.omitted} ${result.omitted === 1 ? "release" : "releases"} not shown`;
    return "No active or recent releases";
  };
  const [height, setHeight] = createSignal(3);
  const [now, setNow] = createSignal(Date.now());
  const ticker = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(ticker));
  return (
    <box paddingX={dimensions().width < 60 ? 1 : 3} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={text().base}>
          Release Queue
          <Show when={rows().length && snapshot()?.omitted}>
            {(count) => <span style={{ fg: text().muted }}>{` · ${count()} more not shown`}</span>}
          </Show>
        </text>
        <text fg={text().muted} onMouseUp={() => context.ui.dialog.clear()}>
          esc
        </text>
      </box>
      <Show when={rows().length} fallback={<text fg={text().muted}>{summary()}</text>}>
        <scrollbox
          ref={attach}
          height={Math.min(height(), Math.max(3, dimensions().height - 8))}
          contentOptions={{
            gap: 1,
            flexGrow: 0,
            minHeight: 0,
            onSizeChange() {
              setHeight(this.height);
            },
          }}
          verticalScrollbarOptions={{
            showArrows: false,
            paddingLeft: 1,
            trackOptions: { foregroundColor: text().muted },
            onChange: scrolled,
          }}
        >
          <For each={rows().map((row) => row.id)}>
            {(_, i) => {
              const row = () => rows()[i()];
              return (
                <Entry
                  context={context}
                  row={row()}
                  holder={rows().find((item) => item.id === row().blockedBy)?.title}
                  selected={index() === i()}
                  refreshing={queue.refreshing()}
                  now={now()}
                  review={() => review(row())}
                />
              );
            }}
          </For>
        </scrollbox>
        <text fg={text().muted}>
          {rows().length > 1 ? "↑↓ select  " : ""}
          {height() > dimensions().height - 8 ? "PgUp/PgDn scroll  " : ""}r refresh
        </text>
      </Show>
    </box>
  );
}

export function openQueue(context: Context) {
  context.ui.dialog.show(() => dialog(context));
  context.ui.dialog.set({ size: "large", centered: true });
}
