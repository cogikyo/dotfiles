import type { ModelInfo } from "@opencode/client/promise";
import { MouseButton, RGBA, type MouseEvent } from "@opentui/core";
import { Plugin } from "@opencode/plugin/tui";
import { Option, Schema } from "effect";
import { createMemo, createSignal, For, Show } from "solid-js";
import { hover, spinner } from "../context/section.tsx";
import { colors } from "../statusline/palette.ts";
import { mix } from "../statusline/working.tsx";
import { daily, formatDaily, MIN_ELAPSED, windowStart } from "./burn.ts";
import { isTarget } from "./overclock.ts";
import { usageProvider, usageProviderList } from "./providers.ts";
import { ACTIVITY_BINS, type Activity, Definition, type FreeOutcome, Snapshot } from "./rpc.ts";
import { BAR_WIDTH, type Cell, DASH, DURATION_WIDTH, formatReset, Held, heldRow, PERCENT_WIDTH, Row } from "./row.tsx";
import { HOUR_MS } from "./types.ts";
import { displayRows, type UsageView } from "./view.ts";

const CLOCK_MS = 60_000;
const SETTLE_MS = 5_000;
const GHOST_FADE = 0.3;
const GAP_CALM_MS = 12 * HOUR_MS;
const GAP_WARN_MS = 24 * HOUR_MS;
const GAP_FULL_MS = 48 * HOUR_MS;
const GAP_STEPS = [GAP_CALM_MS, GAP_WARN_MS, GAP_FULL_MS] as const;
const TARGET_DAYS = 6;
const RATE_CALM = 0.8;
const RATE_WARN = 1.1;
const RATE_FULL = 1.5;
const ROUNDOFF = 1e-9;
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

const ROUTES = new Map([
  ["opencode", "Zen"],
  ["opencode-go", "Go"],
]);
const ALIASES: readonly (readonly [RegExp, string])[] = [
  [/^deepseek-.*-flash/, "Flash"],
  [/^subq-/, "SubQ"],
  [/^big-pickle/, "Pickle"],
];
const NOISE = new Set(["free", "contributor"]);
const ALIAS_WIDTH = 8;
const TOKEN_WIDTH = 5;
const SPARK = "▂▃▄▅▆▇█";
const CLOCK = "\u{f0150}";
const ACTIVITY_STALE_MS = 10 * 60_000;
const IDLE: readonly number[] = Array(ACTIVITY_BINS).fill(0);
const tokens = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });

type Usage = UsageView;
type Route = Pick<FreeOutcome, "providerID" | "modelID">;
type FreeProps = {
  context: Plugin.Context;
  free: Readonly<Record<string, FreeOutcome>>;
  models: readonly ModelInfo[] | undefined;
  activity: Activity | undefined;
  now: number;
};
type Bins = readonly (number | null)[];
type FreeRow = { providerID: string; alias: string; bins?: Bins; total?: number; resetAt?: number };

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
      setSnapshot((current) => ({
        providers: usageProviderList.map(({ id, label, placeholders }) => ({
          id,
          label,
          placeholders: placeholders ? Array.from(placeholders) : undefined,
          windows: [],
          note: "unavailable",
          noteKind: "error" as const,
        })),
        overclock: [],
        free: current.free,
        activity: current.activity,
      }));
    const show = (data: unknown) => {
      const decoded = decode(data);
      if (Option.isNone(decoded)) unavailable();
      else {
        setNow(Date.now());
        setSnapshot(decoded.value);
      }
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
    const overclock = (providerID: string) => {
      if (!isTarget(providerID)) return;
      void rpc
        .overclock({ providerID })
        .then(show)
        .catch((error: unknown) =>
          context.ui.toast.show({
            message: `Overclock: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          }),
        );
    };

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
              free={snapshot().free ?? {}}
              activity={snapshot().activity}
              models={context.data.location.model.list(context.data.session.get(input.sessionID)?.location)}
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

function Dashboard(
  props: FreeProps & {
    providers: readonly Usage[];
    overclock: readonly string[];
    activeID: string;
    refreshing: ReadonlySet<string>;
    collapsed: Readonly<Record<string, boolean>>;
    onRefresh: (providerID: string) => void;
    onOverclock: (providerID: string) => void;
    onToggle: (providerID: string) => void;
  },
) {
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
              overclocked={isTarget(provider.id) && props.overclock.includes(provider.id)}
              refreshing={props.refreshing.has(provider.id)}
              collapsed={provider.id in props.collapsed}
              onRefresh={() => props.onRefresh(provider.id)}
              onOverclock={isTarget(provider.id) ? () => props.onOverclock(provider.id) : undefined}
              onToggle={() => props.onToggle(provider.id)}
              now={props.now}
            />
            <Show when={!(provider.id in props.collapsed)}>
              <Show
                when={displayRows(provider).windows.length > 0}
                fallback={
                  <For each={displayRows(provider).placeholders}>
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
                <For each={displayRows(provider).windows}>
                  {({ window, scoped }) => (
                    <Meter context={props.context} window={window} scoped={scoped} now={props.now} />
                  )}
                </For>
              </Show>
              <Show
                when={
                  isTarget(provider.id) && props.overclock.includes(provider.id) && heldRow(provider.resets, props.now)
                }
              >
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
      <Free {...props} />
    </box>
  );
}

function Free(props: FreeProps) {
  const theme = () => props.context.theme;
  const rows = createMemo(() => freeRows(props.free, props.models, props.activity, props.now));
  const width = () => Math.max(...rows().map((row) => row.alias.length));
  const peak = createMemo(() => Math.max(0, ...rows().flatMap(({ bins }) => bins?.map((value) => value ?? 0) ?? [])));
  return (
    <Show when={rows().length > 0}>
      <box flexDirection="column" gap={0}>
        <text selectable={false} fg={theme().text.base}>
          <b>OpenCode</b>
          <span style={{ fg: theme().text.muted }}> Free</span>
        </text>
        <For each={rows()}>
          {(row) => (
            <box flexDirection="row" gap={0}>
              <text selectable={false} fg={colors.yellow} flexShrink={0}>
                {row.resetAt ? `${CLOCK} ` : "  "}
              </text>
              <text selectable={false} fg={theme().text.base} wrapMode="none" truncate>
                {row.alias.padEnd(width(), " ")}
                <span style={{ fg: theme().text.muted }}>{` ${ROUTES.get(row.providerID) ?? row.providerID}`}</span>
              </text>
              <box flexGrow={1} minWidth={1} />
              <Show when={row.resetAt}>
                {(resetAt) => (
                  <text selectable={false} fg={theme().text.muted} flexShrink={0}>
                    {`${formatReset(new Date(resetAt()).toISOString(), props.now).duration} `}
                  </text>
                )}
              </Show>
              <text selectable={false} fg={row.total ? theme().text.base : theme().text.muted} flexShrink={0}>
                {`${(row.total === undefined ? DASH : tokens.format(row.total)).padStart(TOKEN_WIDTH, " ")} `}
              </text>
              <text selectable={false} flexShrink={0}>
                <For each={spark(props.context, row.bins, peak())}>
                  {(cell) => <span style={{ fg: cell.fg }}>{cell.char}</span>}
                </For>
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  );
}

function freeRows(
  outcomes: Readonly<Record<string, FreeOutcome>>,
  models: readonly ModelInfo[] | undefined,
  activity: Activity | undefined,
  now: number,
) {
  const listed = (models ?? []).filter(free).map(({ providerID, id }) => ({ providerID, modelID: id }));
  const limited = Object.values(outcomes).filter(({ resetAt }) => resetAt !== undefined && resetAt > now);
  const routes = new Map([...listed, ...limited].map((route) => [routeKey(route), route]));
  const order = [...ROUTES.keys()];
  const recent = activity && now - activity.at < ACTIVITY_STALE_MS ? activity.routes : undefined;
  return Array.from(routes, ([key, route]): FreeRow => {
    const resetAt = outcomes[key]?.resetAt;
    const bins = recent && (recent[key] ?? IDLE);
    return {
      providerID: route.providerID,
      alias: alias(route.modelID, models?.find((model) => same(model, route))?.name),
      bins,
      total: bins?.every((value) => value !== null)
        ? bins.reduce<number>((sum, value) => sum + (value ?? 0), 0)
        : undefined,
      resetAt: resetAt !== undefined && resetAt > now ? resetAt : undefined,
    };
  }).toSorted((a, b) => order.indexOf(a.providerID) - order.indexOf(b.providerID) || a.alias.localeCompare(b.alias));
}

function free(model: ModelInfo) {
  return (
    ROUTES.has(model.providerID) &&
    model.enabled &&
    (model.type ?? "chat") === "chat" &&
    model.cost.length > 0 &&
    model.cost.every(({ input, output, cache }) => input === 0 && output === 0 && cache.read === 0 && cache.write === 0)
  );
}

function alias(modelID: string, name = modelID.replaceAll("-", " ")) {
  const known = ALIASES.find(([pattern]) => pattern.test(modelID));
  if (known) return known[1];
  const word = name.split(" ").find((part) => part && !/\d/.test(part) && !NOISE.has(part.toLowerCase())) ?? name;
  const head = word.charAt(0).toUpperCase() + word.slice(1);
  return head.length > ALIAS_WIDTH ? `${head.slice(0, ALIAS_WIDTH - 1)}…` : head;
}

function spark(context: Plugin.Context, bins: Bins | undefined, peak: number): Cell[] {
  const faint = mix(context.theme.text.muted, context.theme.background.base, GHOST_FADE);
  if (!bins) return Array.from({ length: ACTIVITY_BINS }, () => ({ char: "·", fg: faint }));
  return bins.map((value) => {
    if (value === null) return { char: "·", fg: faint };
    if (value <= 0) return { char: "▁", fg: faint };
    const level = Math.min(SPARK.length, Math.ceil((value / peak) * SPARK.length));
    return { char: SPARK[level - 1], fg: RGBA.fromHex(pressureColor((level / SPARK.length) * 100)) };
  });
}

function same(model: ModelInfo, route: Route) {
  return model.providerID === route.providerID && model.id === route.modelID;
}

function routeKey({ providerID, modelID }: Route) {
  return `${providerID}/${modelID}`;
}

function Meter(props: {
  context: Plugin.Context;
  window: Usage["windows"][number];
  scoped: boolean;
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
    const pace = props.scoped ? undefined : burn(props.window, props.now);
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
  onOverclock?: () => void;
  onToggle: () => void;
  now: number;
}) {
  const theme = () => props.context.theme;
  const weekly = () => {
    const window = props.provider.windows.find(({ label }) => label === "W");
    return window && burn(window, props.now);
  };
  const label = () => props.provider.label.match(/^(.+) \[(.+)\]$/);
  const labelColor = () => {
    if (props.active) return colors.orange;
    if (props.overclocked) return theme().text.feedback.error.base;
    return props.refreshing ? colors.orange : theme().text.base;
  };
  const [hovered, setHovered] = createSignal(false);
  const frame = spinner(() => props.refreshing);
  const press = (event: MouseEvent) => {
    if (event.button === MouseButton.LEFT) return props.onRefresh();
    if (event.button !== MouseButton.RIGHT || !props.onOverclock) return;
    event.stopPropagation();
    props.onOverclock();
  };
  const toggle = (event: MouseEvent) => {
    if (event.button !== MouseButton.LEFT) return;
    event.stopPropagation();
    props.onToggle();
  };
  return (
    <box flexDirection="column" gap={0} onMouseDown={press}>
      <box flexDirection="row" gap={0}>
        <Show when={props.overclocked}>
          <text selectable={false} fg={theme().text.feedback.error.base} flexShrink={0}>
            {"\u{f0238} "}
          </text>
        </Show>
        <text selectable={false} fg={labelColor()} flexShrink={0}>
          <b>{label()?.[1] ?? props.provider.label}</b>
          <Show when={label()?.[2]}>{(payer) => <span style={{ fg: theme().text.muted }}>{` ${payer()}`}</span>}</Show>
        </text>
        <Show when={props.refreshing}>
          <text selectable={false} fg={colors.orange}>{` ${frame()}`}</text>
        </Show>
        <box flexGrow={1} minWidth={1} />
        <Show when={weekly()}>
          {(pace) => (
            <text
              selectable={false}
              fg={rateColor(props.context, pace().projection.rate, props.overclocked)}
              flexShrink={0}
            >
              {`${formatDaily(pace().projection.rate)} `}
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
      <Show when={props.provider.note && props.provider.note !== "needs login"}>
        <text selectable={false} fg={noteColor(props.context, props.provider)}>
          {props.provider.note}
        </text>
      </Show>
    </box>
  );
}

function hosted(guest: Usage): { window: Usage["windows"][number]; note?: string }[] {
  const { windows, placeholders } = displayRows(guest);
  if (guest.note) return placeholders.map((label) => ({ window: { label }, note: guest.note }));
  return windows.length
    ? windows.map(({ window }) => ({ window }))
    : placeholders.map((label) => ({ window: { label } }));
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

function burn(window: Usage["windows"][number], now: number) {
  const projection = projected(window, now);
  const used = window.usedPercent;
  if (!projection || used === undefined) return undefined;
  const { runOut, rate, percent } = projection;
  const reset = Date.parse(window.resetAt ?? "");
  const early = reset - (runOut ?? (rate > 0 ? reset + ((100 - percent) / rate) * HOUR_MS : Infinity));
  return {
    projection,
    early,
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
) {
  if (over < -calm) return below;
  if (over <= calm) return near;
  if (over >= full) return colors.pink;
  return over >= warn ? colors.red : colors.yellow;
}

function rateColor(context: Plugin.Context, rate: number, overclocked: boolean) {
  const ratio = (daily(rate) * TARGET_DAYS) / 100;
  if (ratio < RATE_CALM - ROUNDOFF) return context.theme.text.muted;
  if (ratio <= RATE_WARN + ROUNDOFF) return colors.green;
  if (overclocked) return context.theme.text.muted;
  return ratio <= RATE_FULL + ROUNDOFF ? colors.yellow : colors.red;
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
