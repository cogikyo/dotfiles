import type { DialogSelectOption } from "@opencode/plugin/tui/context";
import { RGBA, TextAttributes } from "@opentui/core";
import { Effect } from "effect";
import path from "node:path";
import { createEffect, createMemo, createSignal, Match, onCleanup, Switch, untrack, type JSX } from "solid-js";
import { spinner } from "../context/section.tsx";
import { live as liveMail } from "../mail/live.ts";
import { envelope, mailable } from "../mail/mail.ts";
import { api } from "../mail/rpc.ts";
import { colors, pressure, roles } from "../statusline/palette.ts";
import { mix } from "../statusline/working.tsx";
import { summary, type Detail } from "./park-detail.ts";
import { parked, parkLabels } from "./park.ts";
import { formKind, lead, tally, variants, type Attention, type pending, type Kind as RequestKind } from "./pending.ts";
import { roleColors } from "./role.tsx";
import { icon, kind as roleKind, recover, roles as kinds } from "./roles.ts";
import { api as sessions, limit, type Limit, type Stop } from "./rpc.ts";
import type { Context, Session, Source } from "./source.ts";
import { tag, title, type State } from "./tags.ts";

export type Kind = "open" | "recent";

export type Picker = {
  readonly context: Context;
  readonly source: Source;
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
  readonly icon?: string;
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
  readonly chat?: string;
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

export type Mailed = (sessionID: string) => boolean;

export function inbox(context: Context): Mailed {
  const waiting = liveMail(context, (signal) =>
    context.client
      .rpc(api)
      .parked({}, { location: context.location, signal })
      .then((ids) => new Set(ids)),
  );
  return (sessionID) => waiting()?.has(sessionID) ?? false;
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

const RETRY = 2_000;

export function stopped(context: Context, ids: () => readonly string[]): Stopped {
  const [found, setFound] = createSignal<ReadonlyMap<string, Halt>>(new Map());
  const roots = sorted(ids);
  const issued = new Map<string, number>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let serial = 0;
  let done = false;
  const owned = (list: readonly string[], mine: number) => list.filter((id) => issued.get(id) === mine);
  const show = (list: readonly string[], value: (id: string) => Halt | undefined = () => undefined) =>
    setFound((known) => {
      const map = new Map(known);
      for (const id of list) {
        const next = value(id);
        if (next) map.set(id, next);
        else map.delete(id);
      }
      return map;
    });
  const read = (list: readonly string[], retry = true) => {
    if (done || !list.length) return;
    const mine = ++serial;
    for (const id of list) issued.set(id, mine);
    context.client
      .rpc(sessions)
      .stops({ roots: list })
      .then(
        (stops) => {
          if (done) return;
          const by = new Map(stops.map(({ root, ...stop }) => [root, stop]));
          return show(owned(list, mine), (id) => by.get(id));
        },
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
    ...(
      [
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
      ] as const
    ).map((type) => context.data.on(type, one)),
  ];
  onCleanup(() => {
    done = true;
    offs.forEach((off) => off());
    timers.forEach(clearTimeout);
  });
  return (sessionID) => found().get(sessionID);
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
  const assigned = Map.groupBy(list, (session) => {
    const assignment = recover(session);
    return assignment && roleKind(assignment);
  });
  return idleRoles.flatMap((role) => {
    const label = role ? `${kinds[role].label}s` : "Unassigned";
    const category = `Idle · ${label}`;
    return order(assigned.get(role) ?? [], rank, idleSince).map((session) => {
      const since = idleSince(session);
      return { category, session, age: timeAgo(since, now), footerColor: pressure(now - since, ages) };
    });
  });
}

export function parkedRows(list: Session[], rank: Rank) {
  const byLabel = Map.groupBy<string | undefined, Session>(order(list, rank), (session) => {
    const park = parked(session.metadata);
    return park && parkLabels[park.wake.kind];
  });
  return [...new Set(Object.values(parkLabels))].flatMap((label) =>
    (byLabel.get(label) ?? []).map((session) => ({ category: `Parked · ${label}`, session })),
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

export function watch(context: Context, known: () => Session[], recovered?: ReturnType<typeof pending>): Needs {
  const live = context.data.session as Context["data"]["session"] & Live;
  if (recovered)
    createEffect(() => {
      if (recovered() !== null) return;
      sync(live.active?.() ?? [], (id) => Promise.allSettled([live.permission.sync(id), live.form.sync(id)]));
    });
  createEffect(() => {
    const active = live.active?.() ?? [];
    if (!recovered) {
      for (const id of active) {
        void live.permission.sync(id).catch(() => undefined);
        void live.form.sync(id).catch(() => undefined);
      }
    }
    const ids = new Set(known().map((session) => session.id));
    const owners = recovered?.()?.keys() ?? [
      ...(live.permission.sessions?.() ?? []),
      ...(live.form.sessions?.() ?? []),
    ];
    const roots = new Set([...owners, ...active].map((id) => live.root(id)));
    const missing = [...roots].filter((root) => !ids.has(root) && !live.get(root));
    if (recovered) return sync(missing, (root) => live.sync(root));
    for (const root of missing) void live.sync(root).catch(() => undefined);
  });
  return (id) => {
    const roots = recovered?.();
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

type Aside = ReturnType<typeof aside>;
type RoleIcon = ReturnType<typeof icon>;

const lineWidth = (width: number) => Math.min(LINE_WIDTH, width - 11);

const leadingRole = (role?: RoleIcon) =>
  role === kinds.owner.icon || role === kinds.coordinator.icon ? role : undefined;

const trailingRole = (role?: RoleIcon) => (role === kinds.task.icon || role === kinds.ongoing.icon ? role : undefined);

type Marks = { role?: RoleIcon; mail: boolean; capped: boolean; width: number };

function inset(note: Footer, marks: Marks) {
  return (
    (marks.mail ? 2 : 0) +
    (note.tag ? 2 : 0) +
    (marks.capped ? LIMITED.length + 1 : 0) +
    (leadingRole(marks.role) ? 2 : 0) +
    (note.detail || note.chat ? 2 : 0)
  );
}

function fit(text: string, note: Footer & Aside, marks: Marks) {
  const line = lineWidth(marks.width);
  const available = Math.min(TITLE_WIDTH, line - Bun.stringWidth(note.footer));
  const room = available - inset(note, marks);
  return Bun.sliceAnsi(text, 0, Math.max(1, room), "…");
}

function aside({ footer, prefix = [], ageWidth = 3 }: Footer, role?: RoleIcon) {
  const at = footer.lastIndexOf(" · ");
  const project = footer.slice(0, Math.max(at, 0));
  const age = footer.slice(at < 0 ? 0 : at + 3).padStart(ageWidth);
  const body = [...prefix, ...(project ? [project] : [])].join("  ");
  const side = trailingRole(role);
  const head = side ? (body ? `${body} ` : "") : body ? `${body}   ${age}` : age;
  const time = side ? ` ${age}` : "";
  return { side, lead: head, time, footer: `${head}${side ?? ""}${time}` };
}

function tailFor(note: Footer, text: string, marks: Marks) {
  const { role, width } = marks;
  if (note.expanded) {
    const full = aside({ ...note, footer: note.expanded }, role);
    const used = Bun.stringWidth(text) + Bun.stringWidth(full.footer) + inset(note, marks);
    if (used + 2 <= lineWidth(width)) return full;
  }
  const tail = aside(note, role);
  if (!note.detail && !note.chat) return tail;
  const grow = note.prefix?.length ? 2 : tail.side ? 1 : 3;
  const room = lineWidth(width) - Bun.stringWidth(tail.footer) - inset(note, marks) - grow;
  const span = room - Math.min(Bun.stringWidth(text), Math.floor(room * 0.45));
  if (span < 10) return tail;
  const gap = "  ";
  const reserve = note.chat ? Math.min(Math.floor(span / 2), Bun.stringWidth(note.chat) + gap.length) : 0;
  const park = note.detail && summary(note.detail, span - reserve, gap);
  const left = park ? span - Bun.stringWidth(park) - gap.length : span;
  const chat = note.chat && left > 0 && Bun.sliceAnsi(note.chat, 0, left, "…");
  const label = [park, chat].filter(Boolean).join(gap);
  return aside({ ...note, footer: `${label} · ${note.footer}` }, role);
}

function Tail(props: Aside & { style: { bold: boolean; fg?: RGBA }; lit: boolean }) {
  return (
    <span style={props.style}>
      {props.lead}
      {props.side ? <span style={{ fg: props.lit ? undefined : roleColors[props.side] }}>{props.side}</span> : ""}
      {props.time}
    </span>
  );
}

type Markers = {
  width: () => number;
  mailed: Mailed;
  near?: Near;
  limits: Limited;
  lit: (sessionID: string) => void;
};

export const rows = ({ width, mailed, near, limits, lit }: Markers) =>
  function row(context: Context, session: Session, current: boolean, note: Footer): Option<string> {
    const theme = () => dialog(context);
    const text = title(session);
    const role = icon(session);
    const ahead = leadingRole(role);
    const mail = () => mailable(session) && mailed(session.id);
    const capped = () => limits(session.id);
    const marks = () => ({ role, mail: mail(), capped: capped(), width: width() });
    const tail = note.detail || note.chat || note.expanded ? tailFor(note, text, marks()) : aside(note, role);
    // The host hands `fg` to the gutter only on the selected row; a fresh copy makes `color === focused` mean selected, where an equal theme color would not.
    const focused = RGBA.clone(theme().text.action.primary.focused);
    const [selected, setSelected] = createSignal(false);
    const plain = () => !selected() && !current;
    const gutter = (color: RGBA) => {
      const active = color === focused;
      if (active) lit(session.id);
      setSelected(active);
      return (
        <Mark
          context={context}
          sessionID={session.id}
          current={current}
          active={active}
          color={current && !active ? theme().text.formfield.selected : color}
          lead={note.decision}
        />
      );
    };
    const state = tag(session.title)?.state;
    const style = (color: RGBA) => {
      const here = near?.(session);
      const fg = here === false ? mix(color, theme().background.base, FADE) : color;
      return { bold: here === true, fg: plain() ? fg : undefined };
    };
    return {
      ...note,
      title: text,
      icon: role,
      value: session.id,
      fg: focused,
      gutter,
      footerText: tail.footer,
      footer: () => <Tail {...tail} style={style(note.footerColor ?? theme().text.muted)} lit={selected()} />,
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
          {ahead && <span style={{ fg: selected() ? undefined : roleColors[ahead] }}>{`${ahead} `}</span>}
          {fit(text, { ...note, ...tail }, marks())}
          {mail() ? (
            plain() ? (
              <span style={{ fg: colors.pink }}>{` ${envelope.closed}`}</span>
            ) : (
              ` ${envelope.closed}`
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
    option.icon ?? "",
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
