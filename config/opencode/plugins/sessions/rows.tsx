import type { DialogSelectOption } from "@opencode/plugin/tui/context";
import { RGBA, TextAttributes, type Renderable } from "@opentui/core";
import { Effect } from "effect";
import path from "node:path";
import { createEffect, createMemo, createSignal, Match, onCleanup, Switch, untrack, type JSX } from "solid-js";
import { spinner } from "../context/section.tsx";
import { live as liveMail } from "../mail/live.ts";
import { type Level, mailable } from "../mail/mail.ts";
import { api } from "../mail/rpc.ts";
import { looks } from "../mail/tone.ts";
import { parchment, scroll } from "../question/sidebar.tsx";
import { colors, pressure, roles } from "../statusline/palette.ts";
import { mix } from "../statusline/working.tsx";
import { dither, looks as roleLooks } from "./dither.ts";
import { summary, type Detail } from "./park-detail.ts";
import { parked, parkLabels } from "./park.ts";
import { formKind, lead, tally, variants, type Attention, type pending, type Kind as RequestKind } from "./pending.ts";
import { roleOf, roles as kinds, type Role } from "./roles.ts";
import { api as sessions, limit, type Limit, type Stop } from "./rpc.ts";
import type { Context, Session, Source } from "./source.ts";
import type { Projects } from "./snooze/live.tsx";
import { tag, title, type State } from "./tags.ts";

export type Kind = "open" | "recent";

export type Picker = {
  readonly projects: Projects;
  readonly context: Context;
  readonly source: Source;
  readonly pending: ReturnType<typeof pending>;
  readonly hold: (kind: Kind) => () => void;
  readonly claim: () => () => boolean;
};

/** The host forwards extra fields and renders view footers despite plugin types. */
export type Option<Value> = Omit<DialogSelectOption<Value>, "footer"> & {
  readonly footer?: () => JSX.Element;
  readonly footerText?: string;
  readonly footerColor?: RGBA;
  readonly fg?: RGBA;
  readonly searchText?: string;
  readonly titleView?: () => JSX.Element;
  readonly role?: Role;
  readonly gutter?: (color: RGBA) => JSX.Element;
  readonly decision?: RequestKind;
  readonly details?: readonly string[];
  readonly tag?: Footer["tag"];
};

export type Footer = {
  readonly footer: string;
  readonly ageWidth?: number;
  readonly prefix?: readonly string[];
  readonly expanded?: string;
  readonly detail?: Detail;
  readonly waiting?: boolean;
  readonly footerColor?: RGBA;
  readonly searchText?: string;
  readonly decision?: RequestKind;
  readonly details?: readonly string[];
  readonly tag?: { readonly text: string; readonly color: RGBA };
};

/** Current-desktop match, or undefined until hyprd reports desktops. */
export type Near = (session: Session) => boolean | undefined;

const FADE = 0.3;

type Needs = (sessionID: string) => Attention | undefined;

type Live = {
  readonly active?: () => string[];
  readonly permission: { readonly sessions?: () => string[] };
  readonly form: { readonly sessions?: () => string[] };
};

type Located = { readonly directory: string; readonly project?: { readonly id: string; readonly canonical: string } };

export const located = (context: Context): Located | undefined => context.location;

const TITLE_WIDTH = 61;

const LINE_WIDTH = 79;

const DOTS = 13;

const LIMITED = "child limited";

const dialog = (context: Context) => context.theme.surface("dialog");

function members(context: Context, sessionID: string) {
  const family = context.data.session.family(sessionID);
  return family.includes(sessionID) ? family : [sessionID, ...family];
}

function requests(context: Context, sessionID: string) {
  const ids = members(context, sessionID);
  const { permission, form } = context.data.session;
  let found: Attention | undefined;
  for (const id of ids) {
    found = (permission.list(id) ?? []).reduce((known) => tally(known, "permission"), found);
    for (const item of form.list(id) ?? []) found = tally(found, formKind(item), variants(item));
  }
  return found;
}

export const attention = (context: Context, sessionID: string) => lead(requests(context, sessionID)) ?? false;

export type Mailed = (sessionID: string) => Level | undefined;

export function inbox(context: Context): Mailed {
  const waiting = liveMail(context, (signal) =>
    context.client
      .rpc(api)
      .parked({}, { location: context.location, signal })
      .then((rows) => new Map(rows.map(({ sessionID, level }) => [sessionID, level]))),
  );
  return (sessionID) => waiting()?.get(sessionID);
}

export type Limited = (sessionID: string) => boolean;

type Change = { readonly data: { readonly sessionID: string; readonly error?: { readonly type: string } } };

const sorted = (ids: () => readonly string[]) =>
  createMemo(() => ids().toSorted(), [], {
    equals: (a, b) => a.length === b.length && a.every((id, at) => id === b[at]),
  });

export function limited(context: Context, parents: () => readonly string[]): Limited {
  const [found, setFound] = createSignal<readonly Limit[]>([]);
  const roots = sorted(parents);
  let issued = 0;
  const load = (ids: readonly string[]) => {
    const mine = ++issued;
    context.client
      .rpc(sessions)
      .limited({ roots: ids })
      .then((list) => mine === issued && setFound(list))
      .catch(() => undefined);
  };
  createEffect(() => load(roots()));
  const reload = () => load(untrack(roots));
  const settle = ({ data }: Change) => {
    if ((data.error && limit(data.error)) || untrack(found).some((item) => item.sessionID === data.sessionID)) reload();
  };
  const offs = [
    context.data.on("server.connected", reload),
    ...(
      [
        "session.retry.scheduled",
        "session.step.started",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.metadata.updated",
        "session.deleted",
      ] as const
    ).map((type) => context.data.on(type, settle)),
  ];
  onCleanup(() => offs.forEach((off) => off()));
  const shown = createMemo(
    () =>
      new Set(
        found()
          .filter((item) => !item.waiting || context.data.session.status(item.sessionID) === "running")
          .map((item) => item.root),
      ),
  );
  return (sessionID) => shown().has(sessionID);
}

type Halt = Omit<Stop, "root">;
export type Stopped = (sessionID: string) => Halt | undefined;
export type SetAside = (sessionID: string) => boolean;

const RETRY = 2_000;

type RootEvent =
  | "session.inbox.enqueued"
  | "session.inbox.delivered"
  | "session.inbox.cancelled"
  | "session.execution.failed"
  | "session.execution.succeeded"
  | "session.execution.interrupted"
  | "session.agent.selected"
  | "session.metadata.updated"
  | "session.revert.staged"
  | "session.revert.committed"
  | "session.revert.cleared"
  | "session.archived"
  | "session.unarchived"
  | "session.deleted";

function byRoot<T>(
  context: Context,
  ids: () => readonly string[],
  load: (roots: readonly string[]) => Promise<ReadonlyMap<string, T>>,
  events: readonly RootEvent[],
) {
  const [found, setFound] = createSignal<ReadonlyMap<string, T>>(new Map());
  const roots = sorted(ids);
  const issued = new Map<string, number>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let serial = 0;
  let done = false;
  const owned = (list: readonly string[], mine: number) => list.filter((id) => issued.get(id) === mine);
  const show = (list: readonly string[], by?: ReadonlyMap<string, T>) =>
    setFound((known) => {
      const map = new Map(known);
      for (const id of list) {
        const next = by?.get(id);
        if (next !== undefined) map.set(id, next);
        else map.delete(id);
      }
      return map;
    });
  const read = (list: readonly string[], retry = true) => {
    if (done || !list.length) return;
    const mine = ++serial;
    for (const id of list) issued.set(id, mine);
    load(list).then(
      (by) => !done && show(owned(list, mine), by),
      () => {
        const lost = owned(list, mine);
        if (done || !lost.length) return;
        show(lost);
        if (!retry) return;
        const timer = setTimeout(() => {
          timers.delete(timer);
          read(owned(lost, mine), false);
        }, RETRY);
        timers.add(timer);
      },
    );
  };
  createEffect(() => {
    const current = new Set(roots());
    const gone = [...issued.keys()].filter((id) => !current.has(id));
    gone.forEach((id) => issued.delete(id));
    if (gone.length) show(gone);
    read([...current].filter((id) => !issued.has(id)));
  });
  const all = () => read(untrack(roots));
  const one = ({ data }: { data: { sessionID: string } }) => {
    if (untrack(roots).includes(data.sessionID)) read([data.sessionID]);
  };
  const renamed = () => {
    show(untrack(roots));
    all();
  };
  const offs = [
    context.data.on("server.connected", all),
    context.data.on("plugin.updated", all),
    context.data.on("session.renamed", renamed),
    ...events.map((type) => context.data.on(type, one)),
  ];
  onCleanup(() => {
    done = true;
    offs.forEach((off) => off());
    timers.forEach(clearTimeout);
  });
  return { get: (sessionID: string) => found().get(sessionID), refresh: all };
}

const stopEvents: readonly RootEvent[] = [
  "session.inbox.delivered",
  "session.execution.failed",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.agent.selected",
  "session.metadata.updated",
  "session.revert.staged",
  "session.revert.committed",
  "session.revert.cleared",
  "session.archived",
  "session.unarchived",
  "session.deleted",
];

export const stopped = (context: Context, ids: () => readonly string[]): Stopped =>
  byRoot(
    context,
    ids,
    (roots) =>
      context.client
        .rpc(sessions)
        .stops({ roots })
        .then((stops) => new Map(stops.map(({ root, ...stop }) => [root, stop]))),
    stopEvents,
  ).get;

const asideEvents: readonly RootEvent[] = [
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.metadata.updated",
  "session.revert.committed",
  "session.archived",
  "session.unarchived",
  "session.deleted",
];

export function setAside(context: Context, ids: () => readonly string[]): SetAside {
  const has = byRoot(
    context,
    ids,
    (roots) =>
      context.client
        .rpc(sessions)
        .aside({ roots })
        .then((hits) => new Map(hits.map((id) => [id, true] as const))),
    asideEvents,
  );
  return (sessionID) => !!has.get(sessionID);
}

export function jobs(context: Context, ids: () => readonly string[]) {
  const has = byRoot(
    context,
    ids,
    (roots) =>
      context.client
        .rpc(sessions)
        .jobs({ roots })
        .then((hits) => new Map(hits.map((id) => [id, true] as const))),
    ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
  );
  let pending: ReturnType<typeof setTimeout> | undefined;
  const off = context.data.on("experimental.job.updated", ({ data: { info } }) => {
    if (info.kind === "subagent" || (info.kind === "shell" && info.persistent)) return;
    pending ??= setTimeout(() => {
      pending = undefined;
      has.refresh();
    }, 500);
  });
  const timer = setInterval(has.refresh, 60_000);
  onCleanup(() => {
    off();
    clearTimeout(pending);
    clearInterval(timer);
  });
  return has.get;
}

export const running = (context: Context, sessionID: string) =>
  members(context, sessionID).some((id) => context.data.session.status(id) === "running");

export type Rank = (session: Session) => number;

export const urgency =
  (needs: Needs, mailed: Mailed): Rank =>
  (session) =>
    needs(session.id) || (mailable(session) && mailed(session.id)) ? 0 : 1;

export function order(list: Session[], rank: Rank, time = (session: Session) => session.time.updated) {
  const ranks = new Map(list.map((session) => [session.id, rank(session)]));
  return list.toSorted((a, b) => ranks.get(a.id)! - ranks.get(b.id)! || time(b) - time(a));
}

const idleRoles = ["task", undefined, "ongoing", "coordinator", "owner"] as const;
const idleSince = (session: Session) => session.time.idle ?? session.time.updated;
const ages = [15, 30, 60, 120, 240, 1440, 2880, 4320].map((minutes) => minutes * 60_000);

export function idle(list: Session[], rank: Rank, now: number) {
  const assigned = Map.groupBy(list, roleOf);
  return idleRoles.flatMap((role) => {
    const label = role ? `${kinds[role].label}s` : "Unassigned";
    const category = `Idle · ${label}`;
    return order(assigned.get(role) ?? [], rank, idleSince).map((session) => {
      const since = idleSince(session);
      return {
        group: "Idle" as const,
        category,
        session,
        age: timeAgo(since, now),
        footerColor: pressure(now - since, ages),
      };
    });
  });
}

export function parkedRows(list: Session[], rank: Rank) {
  const byLabel = Map.groupBy<string | undefined, Session>(order(list, rank), (session) => {
    const park = parked(session.metadata);
    return park && parkLabels[park.wake.kind];
  });
  return [...new Set(Object.values(parkLabels))].flatMap((label) =>
    (byLabel.get(label) ?? []).map((session) => ({ group: "Parked" as const, category: `Parked · ${label}`, session })),
  );
}

function sync(ids: string[], read: (id: string) => Promise<unknown>) {
  if (!ids.length) return;
  const work = Effect.forEach(ids, (id) => Effect.promise(() => read(id).catch(() => undefined)), {
    concurrency: 4,
    discard: true,
  });
  const controller = new AbortController();
  void Effect.runPromise(work, { signal: controller.signal }).catch(() => undefined);
  onCleanup(() => controller.abort());
}

export function watch(context: Context, known: () => Session[], recovered: Picker["pending"]["roots"]): Needs {
  const live = context.data.session as Context["data"]["session"] & Live;
  createEffect(() => {
    if (recovered() !== null) return;
    sync(live.active?.() ?? [], (id) => Promise.allSettled([live.permission.sync(id), live.form.sync(id)]));
  });
  createEffect(() => {
    const active = live.active?.() ?? [];
    const ids = new Set(known().map((session) => session.id));
    const owners = recovered()?.keys() ?? [...(live.permission.sessions?.() ?? []), ...(live.form.sessions?.() ?? [])];
    const roots = new Set([...owners, ...active].map((id) => live.root(id)));
    const missing = [...roots].filter((root) => !ids.has(root) && !live.get(root));
    sync(missing, (root) => live.sync(root));
  });
  return (id) => {
    const roots = recovered();
    return roots ? roots.get(id) : requests(context, id);
  };
}

function Spin(props: { color: RGBA }) {
  const frame = spinner(() => true);
  return <text fg={props.color}>{frame()}</text>;
}

type Theme = ReturnType<typeof dialog>;
type MarkStyle = { glyph: string; name: string; color: (theme: Theme) => RGBA };

const fixed = (color: RGBA) => () => color;

export const requestMarks: Record<RequestKind, MarkStyle> = {
  done: { glyph: "\uf11e", name: "Done", color: fixed(colors.green) },
  permission: { glyph: "!", name: "Permission", color: fixed(colors.orange) },
  publish: { glyph: "\u{f011d}", name: "Publish", color: (theme) => theme.text.feedback.info.base },
  workflow: { glyph: "\uf52e", name: "Workflow", color: (theme) => theme.hue.accent[200] },
  park: { glyph: "\uf28b", name: "Park", color: fixed(colors.brightBlue) },
  read: { glyph: scroll, name: "Write-up", color: fixed(parchment) },
  question: { glyph: "?", name: "Question", color: fixed(colors.magenta) },
  stop: { glyph: "\uf28d", name: "Safety stop", color: fixed(colors.red) },
};

function Mark(props: {
  context: Context;
  sessionID: string;
  current: boolean;
  active: boolean;
  color: RGBA;
  lead?: RequestKind;
}) {
  const busy = () => !props.lead && running(props.context, props.sessionID);
  return (
    <Switch fallback={<text fg={props.color}>{props.current ? "●" : " "}</text>}>
      <Match when={props.lead} keyed>
        {(kind) => (
          <text
            fg={props.active ? props.color : requestMarks[kind].color(dialog(props.context))}
            attributes={TextAttributes.BOLD}
          >
            {requestMarks[kind].glyph}
          </text>
        )}
      </Match>
      <Match when={busy()}>
        <Spin color={props.color} />
      </Match>
    </Switch>
  );
}

const lineWidth = (width: number) => Math.min(LINE_WIDTH, width - 11);

type Marks = { mail: boolean; capped: boolean; width: number };

function inset(note: Footer, marks: Marks) {
  return (marks.mail ? 2 : 0) + (note.tag ? 2 : 0) + (marks.capped ? LIMITED.length + 1 : 0) + (note.detail ? 2 : 0);
}

const roomFor = (tail: string, note: Footer, marks: Marks) =>
  Math.min(TITLE_WIDTH, lineWidth(marks.width) - Bun.stringWidth(tail)) - inset(note, marks);

function aside({ footer, prefix = [], ageWidth = 3 }: Footer) {
  const at = footer.lastIndexOf(" · ");
  const project = footer.slice(0, Math.max(at, 0));
  const age = footer.slice(at < 0 ? 0 : at + 3).padStart(ageWidth);
  const body = [...prefix, ...(project ? [project] : [])].join("  ");
  return body ? `${body}   ${age}` : age;
}

function tailFor(note: Footer, text: string, marks: Marks) {
  if (note.expanded) {
    const full = aside({ ...note, footer: note.expanded });
    const used = Bun.stringWidth(text) + Bun.stringWidth(full) + inset(note, marks);
    if (used + 2 <= lineWidth(marks.width)) return full;
  }
  const tail = aside(note);
  if (!note.detail) return tail;
  const grow = note.prefix?.length ? 2 : 3;
  const room = lineWidth(marks.width) - Bun.stringWidth(tail) - inset(note, marks) - grow;
  const span = room - Math.min(Bun.stringWidth(text), Math.floor(room * 0.45));
  if (span < 10) return tail;
  const label = summary(note.detail, span, "  ");
  return aside({ ...note, footer: `${label} · ${note.footer}` });
}

type Markers = {
  width: () => number;
  mailed: Mailed;
  near?: Near;
  limits: Limited;
  lit: (sessionID: string) => void;
  highlight: (node: Renderable) => void;
};

export const rows = ({ width, mailed, near, limits, lit, highlight }: Markers) =>
  function row(context: Context, session: Session, current: boolean, note: Footer): Option<string> {
    const theme = () => dialog(context);
    const text = title(session);
    const role = roleOf(session);
    const look = role && roleLooks[role];
    const mail = () => (mailable(session) ? mailed(session.id) : undefined);
    const badge = () => {
      const level = mail();
      return level ? looks[level] : undefined;
    };
    const capped = () => limits(session.id);
    const marks = () => ({ mail: !!mail(), capped: capped(), width: width() });
    const tail = note.detail || note.expanded ? tailFor(note, text, marks()) : aside(note);
    // The host hands `fg` to the gutter only on the selected row; a fresh copy makes `color === focused` mean selected, where an equal theme color would not.
    const focused = RGBA.clone(theme().text.action.primary.focused);
    const [selected, setSelected] = createSignal(false);
    const plain = () => !selected() && !current;
    const gutter = (color: RGBA) => {
      const active = color === focused;
      if (active) lit(session.id);
      setSelected(active);
      const mark = (
        <Mark
          context={context}
          sessionID={session.id}
          current={current}
          active={active}
          color={current && !active ? theme().text.formfield.selected : color}
          lead={note.decision}
        />
      );
      return active ? <box ref={highlight}>{mark}</box> : mark;
    };
    const state = tag(session.title)?.state;
    const fade = (color: RGBA) => (near?.(session) === false ? mix(color, theme().background.base, FADE) : color);
    const style = (color: RGBA) => ({ bold: near?.(session) === true, fg: plain() ? fade(color) : undefined });
    const fitted = () => Bun.sliceAnsi(text, 0, Math.max(1, roomFor(tail, note, marks())), "…");
    const letters = () => {
      const shown = fitted();
      if (state) return shown;
      if (!role) return <span style={{ italic: true }}>{shown}</span>;
      const lit = look?.lit.exec(shown);
      if (!look || !lit || selected()) return shown;
      return [
        shown.slice(0, lit.index),
        <span style={{ fg: fade(look.color) }}>{lit[0]}</span>,
        shown.slice(lit.index + lit[0].length),
      ];
    };
    const dots = () => {
      if (!look) return "";
      // The mail glyph spills into the cell after it.
      const gap = mail() && !capped() ? "  " : " ";
      const room = roomFor(tail, note, marks()) - Bun.stringWidth(fitted()) - gap.length - 1;
      const { background, text: ink } = theme();
      const cells = selected()
        ? dither(look, Math.min(DOTS, room), ink.action.primary.focused, background.action.primary.focused)
        : dither(look, Math.min(DOTS, room), fade(state ? faded(context, state) : look.dots), background.base);
      return cells.length ? [gap, ...cells.map(({ text, fg }) => <span style={{ fg }}>{text}</span>)] : "";
    };
    return {
      ...note,
      title: text,
      role,
      value: session.id,
      fg: focused,
      gutter,
      footerText: tail,
      footer: () => <span style={style(note.footerColor ?? theme().text.muted)}>{tail}</span>,
      titleView: () => (
        <span style={style(state ? faded(context, state) : theme().text.base)}>
          {note.tag ? (
            plain() ? (
              <span style={{ fg: note.tag.color }}>{`${note.tag.text} `}</span>
            ) : (
              `${note.tag.text} `
            )
          ) : (
            ""
          )}
          {letters()}
          {badge() ? (
            plain() ? (
              <span style={{ fg: badge()!.tone }}>{` ${badge()!.glyph}`}</span>
            ) : (
              ` ${badge()!.glyph}`
            )
          ) : (
            ""
          )}
          {capped() ? (
            plain() ? (
              <span style={{ fg: theme().text.feedback.warning.base }}>{` ${LIMITED}`}</span>
            ) : (
              ` ${LIMITED}`
            )
          ) : (
            ""
          )}
          {dots()}
        </span>
      ),
    };
  };

function faded(context: Context, state: State) {
  const theme = dialog(context);
  if (state === "research" && roles.scout) return mix(roles.scout, theme.background.base, 0.4);
  return theme.text.muted;
}

const signature = (option: Option<unknown>) =>
  [
    JSON.stringify(option.value),
    option.title,
    option.role ?? "",
    option.footerText ?? "",
    option.category ?? "",
    option.searchText ?? "",
    option.decision ?? "",
    option.details?.join("\n") ?? "",
    option.tag?.text ?? "",
    option.fg?.toInts().join(",") ?? "",
  ].join("\u0000");

export function stable<Value>(build: () => Option<Value>[]) {
  return createMemo(build, [], {
    equals: (a, b) => a.length === b.length && a.every((option, at) => signature(option) === signature(b[at])),
  });
}

export function projectName(project?: { canonical: string; name?: string }) {
  if (!project || project.canonical === "/") return undefined;
  return project.name || path.basename(project.canonical);
}

export function timeAgo(timestamp: number, now = Date.now()) {
  const minutes = Math.floor((now - timestamp) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(days / 365)}y`;
}
