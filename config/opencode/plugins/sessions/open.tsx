import path from "node:path";
import type { DialogSelectOption, DialogSelectOptions } from "@opencode/plugin/tui/context";
import { CliRenderEvents, InputRenderable, InputRenderableEvents, type Renderable } from "@opentui/core";
import { batch, createEffect, createMemo, createRoot, createSignal, onCleanup, untrack } from "solid-js";
import { desks, show, type Desks } from "../hyprd/open.ts";
import { glyphs } from "../lanes/label.ts";
import { colors, roles } from "../statusline/palette.ts";
import { flows, reviews } from "./flows.ts";
import { browse, links } from "./links.ts";
import { detail } from "./park-detail.ts";
import { glyph, parked, tone } from "./park.ts";
import { kinds, lead, tally, total, type Kind as Decision } from "./pending.ts";
import { eligible } from "./roles.ts";
import {
  idle,
  inbox,
  limited,
  located,
  order,
  parkedRows,
  projectName,
  requestMarks,
  rows,
  running,
  stable,
  stopped,
  timeAgo,
  urgency,
  watch,
  type Kind,
  type Option,
  type Footer,
  type Picker,
  type Rank,
} from "./rows.tsx";
import { message, sessions, type Context, type Session } from "./source.ts";
import { cycle, summary, words } from "./triage.ts";
import { tag, title } from "./tags.ts";

const WEEK = 7 * 1440 * 60_000;
const PAGE = 50;
const review = { tag: { text: glyphs("review").role!, color: roles.review! }, notice: "Workflow review interrupted" };
const groups = ["Waiting", "Running", "Idle", "Parked", "Stale", "Snoozing"] as const;
type Group = (typeof groups)[number];

let last: Desks | undefined;

function seat(desk: Desks): Rank {
  return (session) => {
    const ws = desk.of.get(session.location.directory) ?? 0;
    if (ws <= 0) return Infinity;
    return ws === desk.here ? 0 : ws;
  };
}

function seats(context: Context, fallback: Rank, directories: () => string[]) {
  const [desk, setDesk] = createSignal(last);
  let done = false;
  onCleanup(() => {
    done = true;
  });
  const asked = new Set<string>();
  let warned = false;
  const warn = (reason: string) => {
    if (warned) return;
    warned = true;
    context.ui.toast.show({ message: `Could not sort sessions by workspace: ${reason}`, variant: "warning" });
  };
  const forget = () => {
    done = true;
    last = undefined;
    setDesk(undefined);
  };
  const ask = async (fresh: string[]) => {
    try {
      const found = await desks(fresh);
      if (done) return;
      if (!found) return forget();
      setDesk((known) => {
        last = { here: found.here, of: new Map([...(known?.of ?? []), ...found.of]) };
        return last;
      });
      if (found.oversized.length) warn(`directory too long for hyprd: ${found.oversized[0]}`);
    } catch (error) {
      if (done) return;
      forget();
      warn(message(error));
    }
  };
  createEffect(() => {
    if (done) return;
    const fresh = [...new Set(directories())].filter((directory) => !asked.has(directory));
    if (!fresh.length) return;
    fresh.forEach((directory) => asked.add(directory));
    void ask(fresh);
  });
  return {
    rank: (): Rank => {
      const known = desk();
      return known ? seat(known) : fallback;
    },
    near: (session: Session) => {
      const known = desk();
      return known && seat(known)(session) === 0;
    },
  };
}

function place(context: Context, session: Session, count: number, age: string) {
  const project = context.data.project.get(session.projectID);
  const name = projectName(project);
  const directory = session.location.directory;
  const base = path.basename(directory);
  const label =
    name && directory !== project?.canonical && name.toLowerCase() !== base.toLowerCase()
      ? `${name} ${base}`
      : name || base;
  const waiting = count ? `${count} waiting` : "";
  const shown = waiting
    ? Bun.sliceAnsi(label, 0, 27 - waiting.length, "…")
    : label.length > 30
      ? `${label.slice(0, 29)}…`
      : label;
  return {
    searchText: `${session.id} ${directory} ${label}`,
    footer: `${shown ? `${shown} · ` : ""}${age}`,
    prefix: waiting ? [waiting] : [],
  };
}

function worktree(context: Context, session: Session) {
  const directory = session.location.directory;
  const project = context.data.project.get(session.projectID);
  const root = session.subpath ? path.resolve(directory, ...session.subpath.split("/").map(() => "..")) : directory;
  const relative = path.relative(project?.canonical ?? root, root);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return undefined;
  const base = path.basename(relative);
  return base.length > 25 ? `${base.slice(0, 24)}…` : base;
}

function spot(context: Context, route: ReturnType<Context["ui"]["router"]["current"]>) {
  return createMemo(() => {
    const session = route.type === "session" ? context.data.session.get(route.sessionID) : undefined;
    if (session) return { directory: session.location.directory, projectID: session.projectID };
    const location = located(context);
    return location && { directory: location.directory, projectID: location.project?.id };
  });
}

function searching({ renderer }: Context) {
  const [active, setActive] = createSignal(false);
  let input: InputRenderable | undefined;
  const cleared = (query: string) => {
    if (!query) setActive(false);
  };
  const typed = (query: string) => {
    if (query) setActive(true);
  };
  const attach = (focused: Renderable | null) => {
    if (input || !(focused instanceof InputRenderable)) return;
    input = focused;
    input.prependListener(InputRenderableEvents.INPUT, cleared);
    input.on(InputRenderableEvents.INPUT, typed);
  };
  renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, attach);
  onCleanup(() => {
    renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, attach);
    input?.off(InputRenderableEvents.INPUT, cleared);
    input?.off(InputRenderableEvents.INPUT, typed);
  });
  return active;
}

function local(context: Context, session: Session, age: string) {
  const label = worktree(context, session);
  return { footer: `${label ? `${label} · ` : ""}${age}` };
}

async function remove(picker: Picker, session: Session) {
  const { context, source } = picker;
  const mine = picker.claim();
  const confirmed = await context.ui.dialog.confirm({
    title: "Delete session",
    message: `Delete "${title(session)}"?`,
    label: { confirm: "Delete" },
  });
  if (confirmed === undefined) return;
  if (confirmed) {
    try {
      await context.client.session.remove({ sessionID: session.id });
      source.drop(session.id);
    } catch (error) {
      context.ui.toast.show({ message: `Failed to delete session: ${message(error)}`, variant: "error" });
    }
  }
  if (mine()) await open(picker, "recent");
}

async function rename(picker: Picker, session: Session) {
  const { context, source } = picker;
  const value = await context.ui.dialog.prompt({
    title: "Rename session",
    placeholder: "Session title",
    value: title(session),
  });
  const next = value?.trim();
  if (!next) return;
  try {
    await context.client.session.update({ sessionID: session.id, title: next });
    source.rename(session.id, next);
  } catch (error) {
    context.ui.toast.show({ message: `Failed to rename session: ${message(error)}`, variant: "error" });
  }
}

function edits(picker: Picker, find: (sessionID: string) => Session | undefined) {
  return [
    {
      bind: "ctrl+d",
      title: "delete",
      onTrigger: (sessionID: string) => {
        const session = find(sessionID);
        if (session) void remove(picker, session);
      },
    },
    {
      bind: "<leader>r",
      title: "rename",
      onTrigger: (sessionID: string) => {
        const session = find(sessionID);
        if (session) void rename(picker, session);
      },
    },
  ];
}

export async function open(picker: Picker, kind: Kind) {
  const { context, source } = picker;
  const release = picker.hold(kind);
  const [pick, close, lookup] = createRoot((dispose) => {
    const route = context.ui.router.current();
    const current = route.type === "session" ? context.data.session.root(route.sessionID) : undefined;
    const here = kind === "recent" ? spot(context, route) : undefined;
    const scoped = (session: Session) => {
      if (!here) return !tag(session.title)?.state;
      const scope = here();
      if (!scope || session.location.directory !== scope.directory) return false;
      return !scope.projectID || session.projectID === scope.projectID;
    };
    const all = () => sessions(context, source.loaded());
    const find = (sessionID: string) => all().find((session) => session.id === sessionID);
    void source.load();
    picker.pending.refresh();
    const needs = watch(context, source.loaded, picker.pending.roots);
    const mailed = inbox(context);
    const fallback = urgency(needs, mailed);
    void context.data.project.sync().catch(() => undefined);
    const list = createMemo(() => all().filter(scoped));
    const live = createMemo(() => list().filter((session) => !tag(session.title)?.state));
    const linked = links(context, here ? all : live, source.load);
    const count = (id: string) => (here ? 0 : (linked()?.counts.get(id) ?? 0));
    const [width, setWidth] = createSignal(context.renderer.width);
    const resize = () => setWidth(context.renderer.width);
    context.renderer.on("resize", resize);
    onCleanup(() => context.renderer.off("resize", resize));
    const seated = here
      ? undefined
      : seats(context, fallback, () => live().map((session) => session.location.directory));
    const rank = seated?.rank ?? (() => fallback);
    const limits = limited(context, () => live().map((session) => session.id));
    const marker = flows(context, () => live().map((session) => session.id));
    const interrupted = reviews(context, () =>
      live()
        .filter(eligible)
        .map((session) => session.id),
    );
    const stops = stopped(context, () => live().map((session) => session.id));
    const halted = (session: Session) =>
      !parked(session.metadata) && context.data.session.status(session.id) !== "running" && !!stops(session.id);
    const [filter, setFilter] = createSignal<Decision>();
    const [opened, setOpened] = createSignal<ReadonlySet<string>>(new Set());
    const decisions = (session: Session) => {
      const found = needs(session.id);
      return halted(session) ? tally(found, "stop") : found;
    };
    const keep = (session: Session) => {
      const only = filter();
      return !only || !!decisions(session)?.counts[only];
    };
    const present = createMemo(() =>
      kinds.filter((name) => list().some((session) => decisions(session)?.counts[name])),
    );
    const searched = here ? searching(context) : () => false;
    const [anchor, setAnchor] = createSignal(current);
    let edge = new Set<string>();
    let lit: string | undefined;
    const row = rows({
      width,
      mailed,
      near: seated?.near,
      limits,
      lit: (sessionID) => {
        lit = sessionID;
        if (edge.has(sessionID)) queueMicrotask(() => setAnchor(sessionID));
      },
    });
    const option = (
      category: string,
      session: Session,
      more: Partial<Pick<Footer, "footerColor" | "tag" | "detail" | "ageWidth">> & {
        mark?: string;
        age?: string;
        notice?: string;
      } = {},
    ): Option<string> => {
      const age = more.age ?? timeAgo(session.time.updated);
      const note: Footer = here ? local(context, session, age) : place(context, session, count(session.id), age);
      const found = decisions(session);
      const { first, label, badge, details } = summary(found, filter(), opened().has(session.id));
      const project = picker.projects(session.id);
      const caption = [label, badge, more.notice, project?.caption].filter(Boolean).join(" ");
      const compact = more.detail || caption;
      const { prefix = [] } = note;
      return {
        ...row(context, session, session.id === current, {
          footer: compact ? age : note.footer,
          ageWidth: more.ageWidth,
          expanded: caption ? note.footer : undefined,
          prefix: [caption || undefined, more.mark, ...prefix].filter((part) => part !== undefined),
          waiting: !!compact,
          detail: more.detail,
          footerColor: more.footerColor,
          decision: first,
          details,
          tag: more.tag,
          searchText: [
            category,
            project?.detail,
            more.notice,
            more.detail?.search,
            ...(compact ? [...prefix, note.footer] : []),
            label,
            found && words(found),
            note.searchText,
          ]
            .filter(Boolean)
            .join(" "),
        }),
        category,
      };
    };
    const weight = (session: Session) => {
      const found = decisions(session);
      const first = lead(found);
      if (here) return found?.counts.permission ? 0 : needs(session.id) ? 1 : first === "stop" ? 2 : 3;
      return first ? kinds.indexOf(first) : kinds.length;
    };
    const parkNote = (group: Group, session: Session) => {
      const park = parked(session.metadata);
      if (park && (group === "Parked" || (group === "Waiting" && !needs(session.id)))) {
        return {
          tag: { text: glyph(park.wake), color: colors[tone[park.wake.kind]] },
          detail: detail(session.id, park, linked()),
        };
      }
      return {};
    };
    const options = stable(() => {
      const now = Date.now();
      const by = rank();
      const reviewing = new Set<string>();
      const sort = (session: Session): Group => {
        const project = picker.projects(session.id);
        if (needs(session.id) || halted(session) || project?.root.recovery || project?.group?.phase === "proposed")
          return "Waiting";
        if (running(context, session.id)) return "Running";
        const wake = parked(session.metadata)?.wake;
        if (wake) return kind === "open" && wake.kind === "qa" && wake.on === "desk" ? "Waiting" : "Parked";
        if (project?.group?.phase === "active") {
          if (interrupted(session.id)) {
            reviewing.add(session.id);
            return "Waiting";
          }
          return project.root.out ? "Idle" : "Snoozing";
        }
        if (now - session.time.updated >= WEEK) return "Stale";
        if (!interrupted(session.id)) return "Idle";
        reviewing.add(session.id);
        return "Waiting";
      };
      const sorted = Map.groupBy(live().filter(keep), sort);
      const closed = list()
        .filter((session) => tag(session.title)?.state && keep(session))
        .toSorted((a, b) => b.time.updated - a.time.updated);
      const start = Math.max(
        0,
        closed.findIndex(({ id }) => id === anchor()),
      );
      const drawn = searched() ? closed : closed.slice(0, start + PAGE);
      edge = new Set(drawn.length < closed.length ? drawn.slice(-10).map(({ id }) => id) : []);
      const idleRows = idle(sorted.get("Idle") ?? [], by, now);
      let ageWidth = 3;
      for (const { age } of idleRows) ageWidth = Math.max(ageWidth, age.length);
      for (const group of groups) {
        if (group === "Idle") continue;
        for (const session of sorted.get(group) ?? [])
          ageWidth = Math.max(ageWidth, timeAgo(session.time.updated, now).length);
      }
      for (const session of closed) ageWidth = Math.max(ageWidth, timeAgo(session.time.updated, now).length);
      return [
        ...groups.flatMap((group) => {
          const members = sorted.get(group) ?? [];
          if (group === "Idle") {
            return idleRows.map(({ category, session, age, footerColor }) => {
              const flow = marker(session.id);
              const mark = flow && `workflow ${flow.done}/${flow.total}`;
              return option(category, session, { age, ageWidth, footerColor, mark });
            });
          }
          if (group === "Parked") {
            return parkedRows(members, by).map(({ category, session }) =>
              option(category, session, {
                ...parkNote(group, session),
                age: timeAgo(session.time.updated, now),
                ageWidth,
              }),
            );
          }
          const ranked = order(members, by);
          const listed =
            group === "Waiting"
              ? ranked.toSorted((a, b) => weight(a) - weight(b) || count(b.id) - count(a.id))
              : ranked;
          return listed.map((session) =>
            option(group, session, {
              ...(reviewing.has(session.id) ? review : parkNote(group, session)),
              age: timeAgo(session.time.updated, now),
              ageWidth,
            }),
          );
        }),
        ...drawn.map((session) => option("Closed", session, { age: timeAgo(session.time.updated, now), ageWidth })),
      ];
    });
    const focus = createMemo<string>((held) => {
      if (here || (lit !== undefined && lit !== held)) return held;
      const [first] = options();
      if (first?.category === "Waiting") return first.value;
      return options().some(({ value }) => value === held) ? held : (first?.value ?? held);
    }, current ?? "");
    const triage = [
      {
        bind: "tab",
        title: "Filter",
        selection: "none" as const,
        onTrigger: () =>
          batch(() => {
            setAnchor(lit);
            setFilter((shown) => cycle(untrack(present), shown));
          }),
      },
      {
        bind: "ctrl+e",
        title: "Expand",
        onTrigger: (sessionID: string) =>
          untrack(() => {
            const session = find(sessionID);
            if (!session || total(decisions(session)) < 2) return;
            setOpened((known) => {
              const next = new Set(known);
              if (!next.delete(sessionID)) next.add(sessionID);
              return next;
            });
          }),
      },
    ];
    const menu: DialogSelectOptions<string> = {
      get title() {
        const only = filter();
        const shown = only ? ` · ${requestMarks[only].name}` : "";
        if (!here) return `Open${shown}`;
        const projectID = here()?.projectID;
        const label = projectID ? projectName(context.data.project.get(projectID)) : undefined;
        return `${label ? `Sessions for ${label}` : "Sessions"}${shown}`;
      },
      placeholder: "Search sessions…",
      get options() {
        return options() as unknown as DialogSelectOption<string>[];
      },
      // A defined current preserves selection by value as options load, even without a matching row.
      get current() {
        return focus();
      },
      actions: here ? [...edits(picker, find), ...triage] : triage,
    };
    const selected = here ? context.ui.dialog.select(menu) : browse(picker, menu, linked);
    if (here) context.ui.dialog.set({ size: "large" });
    return [selected, dispose, find] as const;
  });
  const sessionID = await pick;
  const directory = sessionID ? lookup(sessionID)?.location.directory : undefined;
  release();
  close();
  if (!sessionID) return;
  await show(context.ui, sessionID, directory);
}
