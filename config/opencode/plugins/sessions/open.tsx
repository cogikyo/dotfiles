import path from "node:path";
import type { DialogSelectOption, DialogSelectOptions } from "@opencode/plugin/tui/context";
import { CliRenderEvents } from "@opentui/core";
import { batch, createEffect, createMemo, createRoot, createSignal, onCleanup, untrack } from "solid-js";
import { desks, show, type Desks } from "../hyprd/open.ts";
import { glyphs } from "../lanes/label.ts";
import { colors, roles } from "../statusline/palette.ts";
import { flows, reviews } from "./flows.ts";
import { browse, links } from "./links.ts";
import { detail } from "./park-detail.ts";
import { glyph, parked, tone } from "./park.ts";
import { kinds, lead, tally, total, type Kind as Decision } from "./pending.ts";
import { eligible, taskRole } from "./roles.ts";
import {
  idle,
  inbox,
  jobs,
  limited,
  located,
  order,
  parkedRows,
  projectName,
  requestMarks,
  rows,
  running,
  setAside,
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
import { message, type Context, type Session } from "./source.ts";
import { search } from "./search.ts";
import { cycle, summary, words } from "./triage.ts";
import { title } from "./tags.ts";

const WEEK = 7 * 1440 * 60_000;
const PAGE = 50;
const review = { tag: { text: glyphs("review").role!, color: roles.review! }, notice: "Workflow review interrupted" };
const groups = ["Waiting", "Running", "Idle", "Set aside", "Parked", "Stale", "Snoozing"] as const;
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
  const { context } = picker;
  const value = await context.ui.dialog.prompt({
    title: "Rename session",
    placeholder: "Session title",
    value: title(session),
  });
  const next = value?.trim();
  if (!next) return;
  try {
    await context.client.session.update({ sessionID: session.id, title: next });
  } catch (error) {
    context.ui.toast.show({ message: `Failed to rename session: ${message(error)}`, variant: "error" });
  }
}

function edits(picker: Picker) {
  return [
    {
      bind: "ctrl+d",
      title: "delete",
      onTrigger: (sessionID: string) => {
        const session = picker.source.find(sessionID);
        if (session) void remove(picker, session);
      },
    },
    {
      bind: "<leader>r",
      title: "rename",
      onTrigger: (sessionID: string) => {
        const session = picker.source.find(sessionID);
        if (session) void rename(picker, session);
      },
    },
  ];
}

function createExtras(picker: Picker, kind: Kind, all: () => Session[], live: () => Session[]) {
  const { context, source } = picker;
  const needs = watch(context, all, picker.pending.roots);
  const [ready, setReady] = createSignal(false);
  const paint = () => setReady(true);
  context.renderer.once(CliRenderEvents.FRAME, paint);
  onCleanup(() => context.renderer.off(CliRenderEvents.FRAME, paint));
  const roots = createMemo(() => live().map(({ id }) => id));
  const directories = () => live().map((session) => session.location.directory);
  const data = createMemo(() => {
    if (!ready()) return;
    return untrack(() => {
      picker.pending.refresh();
      void context.data.project.sync().catch(() => undefined);
      const mail = inbox(context);
      const priority = urgency(needs, mail);
      const desk = kind === "open" ? seats(context, priority, directories) : undefined;
      return {
        mail,
        near: desk?.near,
        rank: desk?.rank ?? (() => priority),
        linked: links(context, kind === "open" ? live : all, source.load),
        limits: limited(context, roots),
        marker: flows(context, roots),
        interrupted: reviews(context, roots),
        stops: stopped(context, roots),
        aside: setAside(context, roots),
        job: jobs(context, roots),
      };
    });
  });
  const fallback = urgency(needs, () => undefined);
  return {
    needs,
    mailed: (id: string) => data()?.mail(id),
    near: (session: Session) => data()?.near?.(session),
    limits: (id: string) => !!data()?.limits(id),
    linked: () => data()?.linked(),
    rank: () => data()?.rank() ?? fallback,
    marker: (id: string) => data()?.marker(id),
    interrupted: (id: string) => data()?.interrupted(id),
    stops: (id: string) => data()?.stops(id),
    aside: (id: string) => !!data()?.aside(id),
    job: (id: string) => !!data()?.job(id),
  };
}

function preview(list: Entry[], size: number, lit?: string, current?: string) {
  const from = lit ?? (list[0]?.category === "Waiting" ? undefined : current);
  const at = list.findIndex(({ session }) => session.id === from);
  const offset = Math.max(0, Math.min(at - Math.floor(size / 2), list.length - size));
  return list.slice(offset, offset + size);
}

type Entry = {
  category: string;
  session: Session;
  age?: string;
  footerColor?: Footer["footerColor"];
  group?: Group;
};

function sameTarget(before: Session, now: Session | undefined, kind: Kind) {
  return (
    now?.id === before.id &&
    now.time.created === before.time.created &&
    !now.parentID &&
    now.location.directory === before.location.directory &&
    (kind === "recent" || eligible(now))
  );
}

export async function open(picker: Picker, kind: Kind) {
  const { context, source } = picker;
  const release = picker.hold(kind);
  const [pick, close] = createRoot((dispose) => {
    const route = context.ui.router.current();
    const current = route.type === "session" ? context.data.session.root(route.sessionID) : undefined;
    const here = kind === "recent" ? spot(context, route) : undefined;
    const scoped = (session: Session) => {
      if (!here) return eligible(session);
      const scope = here();
      if (!scope || session.location.directory !== scope.directory) return false;
      return !scope.projectID || session.projectID === scope.projectID;
    };
    const all = createMemo(source.loaded);
    void source.load();
    const list = createMemo(() => all().filter(scoped));
    const live = createMemo(() => (here ? list().filter(eligible) : list()));
    const { needs, mailed, near, limits, linked, rank, marker, interrupted, stops, aside, job } = createExtras(
      picker,
      kind,
      all,
      live,
    );
    const count = (id: string) => (here ? 0 : (linked()?.counts.get(id) ?? 0));
    const [width, setWidth] = createSignal(context.renderer.width);
    const [height, setHeight] = createSignal(context.renderer.height);
    const resize = () =>
      batch(() => {
        setWidth(context.renderer.width);
        setHeight(context.renderer.height);
      });
    context.renderer.on("resize", resize);
    onCleanup(() => context.renderer.off("resize", resize));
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
    const [anchor, setAnchor] = createSignal(current);
    let edge = new Set<string>();
    let lit: string | undefined;
    let target = current ?? "";
    const {
      active: searched,
      full,
      moved,
      highlight,
    } = search(context, !!here, () => {
      lit = undefined;
    });
    const chosen = () => moved() || (lit !== undefined && lit !== target);
    const row = rows({
      width,
      mailed,
      near,
      limits,
      highlight,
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
      const resting = (session: Session): Group => {
        const role = taskRole(session);
        if ((role === "task" || role === "none") && aside(session.id)) return "Set aside";
        return job(session.id) ? "Running" : "Idle";
      };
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
          return project.root.out ? resting(session) : "Snoozing";
        }
        if (now - session.time.updated >= WEEK) return "Stale";
        if (!interrupted(session.id)) return resting(session);
        reviewing.add(session.id);
        return "Waiting";
      };
      const sorted = Map.groupBy(live().filter(keep), sort);
      const closed = here
        ? list()
            .filter((session) => !eligible(session) && keep(session))
            .toSorted((a, b) => b.time.updated - a.time.updated)
        : [];
      const start = Math.max(
        0,
        closed.findIndex(({ id }) => id === anchor()),
      );
      const drawn = searched() ? closed : closed.slice(0, start + PAGE);
      edge = new Set(drawn.length < closed.length ? drawn.slice(-10).map(({ id }) => id) : []);
      const idleRows = idle(
        (sorted.get("Idle") ?? []).filter((session) => searched() || session.metadata?.origin !== "telegram"),
        by,
        now,
      );
      let ageWidth = 3;
      for (const { age } of idleRows) ageWidth = Math.max(ageWidth, age.length);
      for (const group of groups) {
        if (group === "Idle") continue;
        for (const session of sorted.get(group) ?? [])
          ageWidth = Math.max(ageWidth, timeAgo(session.time.updated, now).length);
      }
      for (const session of closed) ageWidth = Math.max(ageWidth, timeAgo(session.time.updated, now).length);
      const entries = groups.flatMap<Entry>((group) => {
        const members = sorted.get(group) ?? [];
        if (group === "Idle") return idleRows;
        if (group === "Parked") return parkedRows(members, by);
        const ranked = order(members, by);
        if (group === "Waiting") ranked.sort((a, b) => weight(a) - weight(b) || count(b.id) - count(a.id));
        return ranked.map((session) => ({ session, category: group, group }));
      });
      for (const session of drawn) entries.push({ session, category: "Closed" });
      const size = Math.max(20, Math.floor(height() / 2));
      const visible = searched() || full() ? entries : preview(entries, size, chosen() ? lit : undefined, current);
      return visible.map(({ category, session, group, age, footerColor }) => {
        const flow = (group === "Idle" || group === "Set aside") && marker(session.id);
        return option(category, session, {
          ...(reviewing.has(session.id) ? review : group && parkNote(group, session)),
          age: age ?? timeAgo(session.time.updated, now),
          ageWidth,
          footerColor,
          mark: flow ? `workflow ${flow.done}/${flow.total}` : undefined,
        });
      });
    });
    const focus = createMemo(() => {
      if (here || searched() || chosen()) return target;
      const [first] = options();
      target =
        first?.category !== "Waiting" && current && options().some(({ value }) => value === current)
          ? current
          : (first?.value ?? current ?? "");
      return target;
    });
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
            const session = source.find(sessionID);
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
      actions: here ? [...edits(picker), ...triage] : triage,
    };
    const selected = here ? context.ui.dialog.select(menu) : browse(picker, menu, linked);
    if (here) context.ui.dialog.set({ size: "large" });
    return [selected, dispose] as const;
  });
  const sessionID = await pick;
  const session = sessionID ? source.find(sessionID) : undefined;
  release();
  close();
  if (!sessionID || !session || (kind === "open" && !eligible(session))) return;
  const mine = picker.claim();
  try {
    const fresh = await context.client.session.get({ sessionID });
    if (!mine()) return;
    if (!sameTarget(session, fresh, kind) || !sameTarget(session, source.find(sessionID), kind)) {
      context.ui.toast.show({ message: "Session moved or closed. Pick it again.", variant: "warning" });
      return;
    }
    await show(context.ui, sessionID, fresh.location.directory);
  } catch (error) {
    if (mine()) context.ui.toast.show({ title: "Could not open session", message: message(error), variant: "error" });
  }
}
