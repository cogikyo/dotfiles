import { MouseButton, RGBA, type MouseEvent } from "@opentui/core";
import { Plugin } from "@opencode/plugin/tui";
import { Option, Schema } from "effect";
import { createSignal, For, Show } from "solid-js";
import { hover, spinner } from "../context/section.tsx";
import { colors } from "../statusline/palette.ts";
import { mix } from "../statusline/working.tsx";
import { MIN_ELAPSED, sameReset, windowStart } from "./burn.ts";
import { usageProvider, usageProviderList } from "./providers.ts";
import { Definition, Snapshot } from "./rpc.ts";
import { BAR_WIDTH, type Cell, DASH, DURATION_WIDTH, formatReset, Held, heldRow, PERCENT_WIDTH, Row } from "./row.tsx";
import { HOUR_MS, type ProviderUsage } from "./types.ts";

const CLOCK_MS = 60_000;
const SETTLE_MS = 5_000;
const GHOST_FADE = 0.3;
const PACE_CALM = 1.25;
const PACE_WARN = 1.5;
const PACE_FULL = 2;
const GAP_CALM_MS = 12 * HOUR_MS;
const GAP_WARN_MS = 24 * HOUR_MS;
const GAP_FULL_MS = 48 * HOUR_MS;
const PACE_STEPS = [Math.log2(PACE_CALM), Math.log2(PACE_WARN), Math.log2(PACE_FULL)] as const;
const GAP_STEPS = [GAP_CALM_MS, GAP_WARN_MS, GAP_FULL_MS] as const;
const ROUNDOFF = 1e-9;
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
              now={props.now}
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
                        bar={usageBar(props.context, { label }, props.now)}
                        duration={DASH}
                        exact={DASH}
                      />
                    )}
                  </For>
                }
              >
                <For each={rows(provider.windows)}>
                  {({ window, scoped }) => (
                    <Meter
                      context={props.context}
                      window={window}
                      scoped={scoped}
                      overclocked={props.overclock.includes(provider.id)}
                      now={props.now}
                    />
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
                      <Meter
                        context={props.context}
                        window={window}
                        scoped={false}
                        overclocked={props.overclock.includes(guest.id)}
                        now={props.now}
                        note={note}
                      />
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
  overclocked: boolean;
  now: number;
  note?: string;
}) {
  const theme = () => props.context.theme;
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
    return pct === undefined ? undefined : { percent: formatPercent(pct), color: pressureColor(pct) };
  };
  const peek = () => {
    const pace = props.scoped ? undefined : burn(props.context, props.window, props.now, props.overclocked);
    if (!pace) return undefined;
    const { runOut, percent } = pace.projection;
    const text =
      runOut === undefined
        ? { duration: formatLeft(100 - percent), exact: formatReset(props.window.resetAt ?? "", props.now).exact }
        : { duration: formatEarly(pace.early), exact: formatReset(new Date(runOut).toISOString(), props.now).exact };
    return { ...text, color: pace.hover };
  };
  return (
    <Row
      context={props.context}
      label={props.window.label}
      percent={fill()?.percent ?? DASH.padEnd(PERCENT_WIDTH, " ")}
      percentColor={fill()?.color ?? theme().text.muted}
      bar={usageBar(props.context, props.window, props.now)}
      duration={columns().duration}
      exact={columns().exact}
      hover={peek()}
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
  now: number;
}) {
  const theme = () => props.context.theme;
  const name = () => props.provider.label.match(/^.*? \[([^\]]+)\]$/)?.[1] ?? props.provider.label;
  const weekly = () => {
    const window = props.provider.windows.find(({ label }) => label === "W");
    return window && burn(props.context, window, props.now, props.overclocked);
  };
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
        <text selectable={false} fg={theme().text.feedback.error.base} flexShrink={0}>
          {"\u{f0238} "}
        </text>
      </Show>
      <text selectable={false} fg={labelColor()} flexShrink={0}>
        <b>{name()}</b>
      </text>
      <Show when={props.refreshing}>
        <text selectable={false} fg={colors.orange}>{` ${frame()}`}</text>
      </Show>
      <Show when={props.provider.note}>
        <text selectable={false} fg={noteColor(props.context, props.provider)}>{` ${props.provider.note}`}</text>
      </Show>
      <box flexGrow={1} minWidth={1} />
      <Show when={weekly()}>
        {(pace) => (
          <text selectable={false} fg={pace().header} flexShrink={0}>
            {`${formatBurn(pace().projection.rate)} `}
          </text>
        )}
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
      scoped: window.label !== "W" && sameReset(Date.parse(window.resetAt ?? ""), weekly),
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

function usageBar(context: Plugin.Context, window: Usage["windows"][number], now: number): Cell[] {
  const { usedPercent } = window;
  const projection = projected(window, now);
  const fg = usedPercent === undefined ? context.theme.text.muted : RGBA.fromHex(pressureColor(usedPercent));
  const filled = usedPercent === undefined ? 0 : cells(usedPercent);
  const ghosted = projection ? Math.max(filled, cells(projection.percent)) : filled;
  const ghost = mix(fg, context.theme.background.base, GHOST_FADE);
  const marker = paceMarker(window, now);
  const pace = paceColor(context, window, now);
  return Array.from({ length: BAR_WIDTH }, (_, i) => {
    if (i === marker) return { char: "┃", fg: pace };
    if (i < filled) return { char: "█", fg };
    if (i < ghosted) return { char: "▒", fg: ghost };
    return { char: "░", fg };
  });
}

function cells(percent: number) {
  return Math.max(0, Math.min(BAR_WIDTH, Math.round((percent / 100) * BAR_WIDTH)));
}

function pressureColor(usedPercent: number) {
  const percent = Number.isFinite(usedPercent) ? Math.max(0, Math.min(100, usedPercent)) : 0;
  const tier = [15, 30, 45, 60, 70, 80, 90, 95].findIndex((limit) => percent < limit);
  return PRESSURE[tier === -1 ? PRESSURE.length - 1 : tier];
}

function pacePercent(window: Usage["windows"][number], now: number) {
  const end = Date.parse(window.resetAt ?? "");
  const start = windowStart(window.period, end);
  if (start === undefined) return undefined;
  const elapsed = (now - start) / (end - start);
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 1) return undefined;
  return elapsed * 100;
}

function paceMarker(window: Usage["windows"][number], now: number) {
  const percent = pacePercent(window, now);
  if (percent === undefined || percent < MIN_ELAPSED * 100) return undefined;
  return Math.min(BAR_WIDTH - 1, Math.floor((percent / 100) * BAR_WIDTH));
}

function paceColor(context: Plugin.Context, window: Usage["windows"][number], now: number) {
  const expected = pacePercent(window, now);
  const percent = window.usedPercent;
  if (expected === undefined || percent === undefined) return context.theme.text.muted;
  return percent <= expected ? colors.orange : context.theme.text.feedback.error.base;
}

function projected(window: Usage["windows"][number], now: number) {
  return Date.parse(window.resetAt ?? "") > now ? window.projection : undefined;
}

function burn(context: Plugin.Context, window: Usage["windows"][number], now: number, overclocked: boolean) {
  const projection = projected(window, now);
  const used = window.usedPercent;
  if (!projection || used === undefined) return undefined;
  const pace = (projection.percent - used) / (100 - used);
  const { runOut, rate, percent } = projection;
  const reset = Date.parse(window.resetAt ?? "");
  const early = reset - (runOut ?? (rate > 0 ? reset + ((100 - percent) / rate) * HOUR_MS : Infinity));
  return {
    projection,
    early,
    header: ink(Math.log2(pace), PACE_STEPS, [colors.green, context.theme.text.muted], overclocked),
    hover: ink(early, GAP_STEPS, [colors.blue, colors.green]),
  };
}

function formatLeft(short: number) {
  if (short <= ROUNDOFF) return "0%";
  return short < 1 ? "+<1%" : `+${Math.round(short)}%`;
}

function formatEarly(ms: number) {
  const hours = ms / HOUR_MS;
  if (hours < 1) return "-<1h";
  return hours < 48 ? `-${Math.floor(hours)}h` : `-${Math.floor(hours / 24)}d`;
}

function ink(
  over: number,
  [calm, warn, full]: readonly [number, number, number],
  [below, near]: readonly [RGBA, RGBA],
  overclocked = false,
) {
  if (over < -calm) return below;
  if (over <= calm || overclocked) return near;
  if (over >= full) return colors.pink;
  return over >= warn ? colors.red : colors.yellow;
}

function formatBurn(rate: number) {
  const tenths = Math.round(rate * 10) / 10;
  return `${tenths < 10 ? tenths.toFixed(1) : Math.round(tenths)}%/h`;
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
