import { MouseButton, type MouseEvent } from "@opentui/core";
import { Plugin } from "@opencode/plugin/tui";
import { Option, Schema } from "effect";
import { createSignal, For, Show } from "solid-js";
import { hover, spinner } from "../context/section.tsx";
import { colors } from "../statusline/palette.ts";
import { usageProvider, usageProviderList } from "./providers.ts";
import { Definition, Snapshot } from "./rpc.ts";
import { BAR_WIDTH, DASH, DURATION_WIDTH, formatReset, Held, heldRow, PERCENT_WIDTH, Row } from "./row.tsx";
import type { ProviderUsage } from "./types.ts";

const CLOCK_MS = 60_000;
const SETTLE_MS = 5_000;
const SAME_RESET_MS = 5 * 60_000;
const PLACEHOLDER_LABELS = ["H", "W"];
const PRESSURE = [
  "#7492ef",
  "#9db2f4",
  "#95cb79",
  "#9fd883",
  "#f5d599",
  "#f5c069",
  "#f08898",
  "#f29ca9",
  "#ea76c0",
] as const;
const decode = Schema.decodeUnknownOption(Snapshot);

type Usage = Pick<ProviderUsage, "id" | "label" | "resets" | "note" | "noteKind"> & {
  readonly windows: ReadonlyArray<ProviderUsage["windows"][number]>;
  readonly placeholders?: ReadonlyArray<string>;
};

export default Plugin.define({
  id: "usage",
  setup(context) {
    const rpc = context.client.rpc(Definition);
    const [snapshot, setSnapshot] = createSignal<Snapshot>({ providers: [], overclock: [] });
    const [refreshing, setRefreshing] = createSignal<ReadonlySet<string>>(new Set());
    const [now, setNow] = createSignal(Date.now());
    const [collapsed, setCollapsed] = context.storage.store<Record<string, boolean>>("collapsed", { initial: {} });
    const toggle = (providerID: string) =>
      void setCollapsed((draft) => {
        if (draft[providerID]) delete draft[providerID];
        else draft[providerID] = true;
      });

    const unavailable = () =>
      setSnapshot({
        providers: usageProviderList.map(({ id, label }) => ({
          id,
          label,
          windows: [],
          note: "unavailable",
          noteKind: "error" as const,
        })),
        overclock: [],
      });
    const show = (data: unknown) => {
      const decoded = decode(data);
      if (Option.isSome(decoded)) setSnapshot(decoded.value);
      else unavailable();
    };
    const mark = (providerID: string, active: boolean) =>
      setRefreshing((current) => {
        const next = new Set(current);
        if (active) next.add(providerID);
        else next.delete(providerID);
        return next;
      });
    const refresh = (providerID?: string) => {
      if (providerID && refreshing().has(providerID)) return;
      if (providerID) mark(providerID, true);
      void rpc
        .refresh({ providerID })
        .then(show)
        .catch(unavailable)
        .finally(() => providerID && mark(providerID, false));
    };
    const overclock = (providerID: string) =>
      void rpc
        .overclock({ providerID })
        .then(show)
        .catch((error: unknown) =>
          context.ui.toast.show({
            message: `Overclock: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          }),
        );

    let settle: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => refresh(), SETTLE_MS);
    };

    void rpc.list({}).then(show).catch(unavailable);
    const clock = setInterval(() => setNow(Date.now()), CLOCK_MS);
    const disposers = [
      rpc.events.on("updated", (event) => show(event.data)),
      context.data.on("session.execution.succeeded", schedule),
      context.ui.slot({
        prepend: "sidebar.content",
        render: (input) => (
          <Show when={!context.data.session.get(input.sessionID)?.parentID}>
            <Dashboard
              context={context}
              providers={snapshot().providers}
              overclock={snapshot().overclock}
              activeID={context.data.session.get(input.sessionID)?.model?.providerID ?? ""}
              refreshing={refreshing()}
              now={now()}
              collapsed={collapsed}
              onRefresh={refresh}
              onOverclock={overclock}
              onToggle={toggle}
            />
          </Show>
        ),
      }),
    ];

    return () => {
      clearInterval(clock);
      if (settle) clearTimeout(settle);
      for (const dispose of disposers) dispose();
    };
  },
});

function Dashboard(props: {
  context: Plugin.Context;
  providers: readonly Usage[];
  overclock: readonly string[];
  activeID: string;
  refreshing: ReadonlySet<string>;
  now: number;
  collapsed: Readonly<Record<string, boolean>>;
  onRefresh: (providerID: string) => void;
  onOverclock: (providerID: string) => void;
  onToggle: (providerID: string) => void;
}) {
  const theme = () => props.context.theme;
  return (
    <box flexDirection="column" gap={0} paddingLeft={1}>
      <For each={props.providers.filter((provider) => !usageProvider(provider.id)?.host)}>
        {(provider) => (
          <box flexDirection="column" gap={0}>
            <Header
              context={props.context}
              provider={provider}
              active={provider.id === props.activeID}
              overclocked={props.overclock.includes(provider.id)}
              refreshing={props.refreshing.has(provider.id)}
              collapsed={provider.id in props.collapsed}
              onRefresh={() => props.onRefresh(provider.id)}
              onOverclock={() => props.onOverclock(provider.id)}
              onToggle={() => props.onToggle(provider.id)}
            />
            <Show when={!(provider.id in props.collapsed)}>
              <Show
                when={provider.windows.length > 0}
                fallback={
                  <For each={provider.placeholders ?? PLACEHOLDER_LABELS}>
                    {(label) => (
                      <Row
                        context={props.context}
                        label={label}
                        percent={DASH.padEnd(PERCENT_WIDTH, " ")}
                        percentColor={theme().text.muted}
                        bar={"░".repeat(BAR_WIDTH)}
                        barColor={theme().text.muted}
                        duration={DASH}
                        exact={DASH}
                      />
                    )}
                  </For>
                }
              >
                <For each={rows(provider.windows)}>
                  {({ window, scoped }) => (
                    <Meter context={props.context} window={window} scoped={scoped} now={props.now} />
                  )}
                </For>
              </Show>
              <Show when={props.overclock.includes(provider.id) && heldRow(provider.resets, props.now)}>
                {(row) => <Held context={props.context} row={row()} />}
              </Show>
              <For each={props.providers.filter((guest) => usageProvider(guest.id)?.host === provider.id)}>
                {(guest) => (
                  <For each={hosted(guest)}>
                    {({ window, note }) => (
                      <Meter context={props.context} window={window} scoped={false} now={props.now} note={note} />
                    )}
                  </For>
                )}
              </For>
            </Show>
          </box>
        )}
      </For>
    </box>
  );
}

function Meter(props: {
  context: Plugin.Context;
  window: Usage["windows"][number];
  scoped: boolean;
  now: number;
  note?: string;
}) {
  const muted = () => props.context.theme.text.muted;
  const columns = () => {
    if (props.note !== undefined) return { duration: "", exact: props.note };
    const { units, resetAt } = props.window;
    if (units) {
      return { duration: `${Math.floor(units.balance)}u`.padEnd(DURATION_WIDTH - 1, " "), exact: hourly(units.rate) };
    }
    return resetAt && !props.scoped ? formatReset(resetAt, props.now) : { duration: "", exact: "" };
  };
  const fill = () => {
    const pct = props.window.usedPercent;
    return pct === undefined
      ? undefined
      : { percent: formatPercent(pct), bar: usageBar(pct), color: pressureColor(pct) };
  };
  return (
    <Row
      context={props.context}
      label={props.window.label}
      percent={fill()?.percent ?? DASH.padEnd(PERCENT_WIDTH, " ")}
      percentColor={fill()?.color ?? muted()}
      bar={fill()?.bar ?? "░".repeat(BAR_WIDTH)}
      barColor={fill()?.color ?? muted()}
      marker={paceMarker(props.window.label, props.window.resetAt, props.now)}
      markerColor={paceColor(props.context, props.window, props.now)}
      duration={columns().duration}
      exact={columns().exact}
    />
  );
}

function Header(props: {
  context: Plugin.Context;
  provider: Usage;
  active: boolean;
  overclocked: boolean;
  refreshing: boolean;
  collapsed: boolean;
  onRefresh: () => void;
  onOverclock: () => void;
  onToggle: () => void;
}) {
  const theme = () => props.context.theme;
  const heading = () => props.provider.label.match(/^(.*?) (\[[^\]]+\])$/);
  const labelColor = () => {
    if (props.active) return colors.orange;
    if (props.overclocked) return theme().text.feedback.error.base;
    return props.refreshing ? colors.orange : theme().text.base;
  };
  const [hovered, setHovered] = createSignal(false);
  const frame = spinner(() => props.refreshing);
  const press = (event: MouseEvent) => {
    if (event.button === MouseButton.LEFT) return props.onRefresh();
    if (event.button !== MouseButton.RIGHT) return;
    event.stopPropagation();
    props.onOverclock();
  };
  const toggle = (event: MouseEvent) => {
    if (event.button !== MouseButton.LEFT) return;
    event.stopPropagation();
    props.onToggle();
  };
  return (
    <box flexDirection="row" gap={0} onMouseDown={press}>
      <Show when={props.overclocked}>
        <text selectable={false} fg={theme().text.feedback.error.base}>
          {"\u{f0238} "}
        </text>
      </Show>
      <text selectable={false} fg={labelColor()}>
        <b>{heading()?.[1] ?? props.provider.label}</b>
      </text>
      <Show when={props.refreshing}>
        <text selectable={false} fg={colors.orange}>{` ${frame()}`}</text>
      </Show>
      <Show when={props.provider.note}>
        <text selectable={false} fg={noteColor(props.context, props.provider)}>{` ${props.provider.note}`}</text>
      </Show>
      <box flexGrow={1} minWidth={1} />
      <Show when={heading()?.[2]}>
        <text selectable={false} fg={labelColor()} flexShrink={0}>
          <b>{`${heading()?.[2]} `}</b>
        </text>
      </Show>
      <text
        selectable={false}
        fg={hovered() ? hover : theme().text.muted}
        flexShrink={0}
        onMouseDown={toggle}
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
      >
        {props.collapsed ? "\u{f0b2c}" : "\u{f0b27}"}
      </text>
    </box>
  );
}

// Anthropic can report weekly sub-limit resets minutes apart from W.
function rows(windows: Usage["windows"]) {
  const weekly = Date.parse(windows.find((window) => window.label === "W")?.resetAt ?? "");
  return windows
    .map((window) => ({
      window,
      scoped: window.label !== "W" && Math.abs(Date.parse(window.resetAt ?? "") - weekly) <= SAME_RESET_MS,
    }))
    .filter(({ window, scoped }) => !scoped || Math.round(window.usedPercent ?? 0) > 0);
}

function hosted(guest: Usage): { window: Usage["windows"][number]; note?: string }[] {
  const labels = guest.placeholders ?? guest.windows.map((window) => window.label);
  if (guest.note) return labels.map((label) => ({ window: { label }, note: guest.note }));
  return (guest.windows.length ? guest.windows : labels.map((label) => ({ label }))).map((window) => ({ window }));
}

function hourly(rate: number) {
  return rate === 0 ? "0/h" : `${rate.toFixed(1)}/h`;
}

function usageBar(percent: number) {
  const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round((percent / 100) * BAR_WIDTH)));
  return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
}

function pressureColor(usedPercent: number) {
  const percent = Number.isFinite(usedPercent) ? Math.max(0, Math.min(100, usedPercent)) : 0;
  const tier = [15, 30, 45, 60, 70, 80, 90, 95].findIndex((limit) => percent < limit);
  return PRESSURE[tier === -1 ? PRESSURE.length - 1 : tier];
}

function previousMonth(reset: Date) {
  const start = new Date(reset);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 1);
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(day, lastDay));
  return start.getTime();
}

function pacePercent(label: string, resetAt: string | undefined, now: number) {
  if (!resetAt) return undefined;
  const reset = new Date(resetAt);
  const end = reset.getTime();
  if (!Number.isFinite(end)) return undefined;

  const start =
    label === "H"
      ? end - 5 * 60 * 60 * 1000
      : label === "M" || label === "C" || label === "O"
        ? previousMonth(reset)
        : end - 7 * 24 * 60 * 60 * 1000;
  const elapsed = (now - start) / (end - start);
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 1) return undefined;
  return elapsed * 100;
}

function paceMarker(label: string, resetAt: string | undefined, now: number) {
  const percent = pacePercent(label, resetAt, now);
  if (percent === undefined || percent < 10) return undefined;
  return Math.min(BAR_WIDTH - 1, Math.floor((percent / 100) * BAR_WIDTH));
}

function paceColor(context: Plugin.Context, window: Usage["windows"][number], now: number) {
  const expected = pacePercent(window.label, window.resetAt, now);
  const percent = window.usedPercent;
  if (expected === undefined || percent === undefined) return context.theme.text.muted;
  return percent <= expected ? colors.orange : context.theme.text.feedback.error.base;
}

function formatPercent(percent: number) {
  const rounded = Math.max(0, Math.min(100, Math.round(percent)));
  return rounded >= 100 ? "100" : `${String(rounded).padStart(2, "0")}%`;
}

function noteColor(context: Plugin.Context, provider: Usage) {
  const { theme } = context;
  if (provider.noteKind === "info") return theme.text.muted;
  if (provider.noteKind === "warn") return theme.text.feedback.warning.base;
  if (provider.noteKind === "error") return theme.text.feedback.error.base;
  if (provider.windows.length > 0 && provider.note?.startsWith("stale ")) return theme.text.muted;
  return theme.text.feedback.error.base;
}
