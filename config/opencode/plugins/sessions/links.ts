import type { DialogSelectOption, DialogSelectOptions } from "@opencode/plugin/tui/context";
import { createMemo, createSignal, mergeProps, onCleanup, untrack } from "solid-js";
import { parked } from "./park.ts";
import type { Picker } from "./rows.tsx";
import { api, type Wait } from "./rpc.ts";
import type { Context, Session } from "./source.ts";
import { tag, title } from "./tags.ts";

export function graph(edges: readonly Wait[]) {
  const on = new Map(edges.map((edge) => [edge.id, edge.on]));
  const waiting = Map.groupBy(edges, (edge) => edge.on);
  const counts = new Map<string, number>();
  const pending = new Map([...waiting].map(([id, children]) => [id, children.length]));
  const leaves = [...on.keys()].filter((id) => !pending.has(id));
  for (const id of leaves) {
    const parent = on.get(id);
    if (!parent) continue;
    counts.set(parent, (counts.get(parent) ?? 0) + 1 + (counts.get(id) ?? 0));
    const left = pending.get(parent)! - 1;
    if (left) pending.set(parent, left);
    else {
      pending.delete(parent);
      leaves.push(parent);
    }
  }
  const cycle = new Set(pending.keys());
  for (const start of pending.keys()) {
    const ring = [];
    let total = 0;
    for (let id = start; pending.delete(id); id = on.get(id)!) {
      ring.push(id);
      total += counts.get(id) ?? 0;
    }
    for (const id of ring) counts.set(id, total);
  }
  return { on, waiting, counts, cycle };
}

type Keep = (edge: Wait) => boolean;

const without =
  (id: string): Keep =>
  (edge) =>
    edge.id !== id && edge.on !== id;

function visible(roots: Session[], hidden: string): Keep {
  const forks = Map.groupBy(roots, (session) => session.fork?.sessionID);
  const safe = new Set<string>();
  const include = (parent?: string) => {
    for (const { id } of forks.get(parent) ?? []) if (id !== hidden) safe.add(id);
  };
  include();
  for (const id of safe) include(id);
  return (edge) => safe.has(edge.id) && safe.has(edge.on);
}

function listen(context: Context, live: () => Session[], refresh: (keep?: Keep) => void) {
  const { data } = context;
  const drop = ({ data: event }: { data: { sessionID: string } }) => refresh(without(event.sessionID));
  return [
    data.on("session.deleted", drop),
    data.on("session.archived", drop),
    data.on("session.unarchived", () => refresh()),
    data.on("session.created", ({ data: event }) => {
      if (!event.parentID) refresh();
    }),
    data.on("session.forked", ({ data: event }) => refresh(visible(untrack(live), event.sessionID))),
    data.on("session.renamed", ({ data: event }) => {
      const marked = tag(event.title);
      if (marked?.flags.includes("refusals")) return refresh(visible(untrack(live), event.sessionID));
      refresh(marked?.state ? without(event.sessionID) : undefined);
    }),
    data.on("session.metadata.updated", ({ data: { sessionID, metadata } }) => {
      if (context.data.session.get(sessionID)?.parentID) return;
      if (metadata.closed !== undefined) return refresh(without(sessionID));
      const wake = parked(metadata)?.wake;
      const target = wake?.kind === "blocked" ? wake.on : undefined;
      refresh((edge) => edge.id !== sessionID || edge.on === target);
    }),
  ];
}

export function links(context: Context, live: () => Session[], reload: () => Promise<void>) {
  const [edges, setEdges] = createSignal<readonly Wait[] | null>();
  let request: { controller: AbortController; checks: Keep[] } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  const load = async () => {
    timer = undefined;
    dirty = false;
    const controller = new AbortController();
    const checks: Keep[] = [];
    request = { controller, checks };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    try {
      const list = await context.client.rpc(api).waits({}, { signal });
      if (!controller.signal.aborted) setEdges(list.filter((edge) => checks.every((keep) => keep(edge))));
    } catch {
      if (!controller.signal.aborted) setEdges(null);
    } finally {
      if (request?.controller === controller) {
        request = undefined;
        if (dirty) refresh();
      }
    }
  };
  const refresh = (keep?: Keep) => {
    if (keep) {
      request?.checks.push(keep);
      setEdges((known) => {
        if (!known) return known;
        const kept = known.filter(keep);
        return kept.length === known.length ? known : kept;
      });
    }
    if (request) dirty = true;
    else timer ??= setTimeout(() => void load(), 50);
  };
  const offs = listen(context, live, refresh);
  const reset = () => {
    request?.controller.abort();
    request = undefined;
    clearTimeout(timer);
  };
  offs.push(
    context.data.on("server.connected", () => {
      reset();
      setEdges(undefined);
      void reload();
      void load();
    }),
  );
  void load();
  onCleanup(() => {
    reset();
    offs.forEach((off) => off());
  });
  return createMemo(() => {
    const list = edges();
    if (!list) return list;
    const roots = new Map(live().map((session) => [session.id, session]));
    return { roots, ...graph(list.filter(({ id, on }) => roots.has(id) && roots.has(on))) };
  });
}

type Links = ReturnType<typeof links>;

const back = (category: string) => [{ category, title: "Back to Open", value: null }];

function blocker(id: string, parent: string, { on, cycle }: ReturnType<typeof graph>) {
  if (on.get(parent) === id) return "Waiting on each other · cycle";
  return cycle.has(id) ? "Waits on · cycle" : "Waits on";
}

function related(id: string, data: ReturnType<Links>): DialogSelectOption<string | null>[] {
  if (!data) return data === null ? back("Links unavailable") : [];
  const { on, waiting, cycle, roots } = data;
  const name = (key: string) => title(roots.get(key)!);
  const options: DialogSelectOption<string>[] = [];
  const parent = on.get(id);
  if (parent && parent !== id)
    options.push({ category: blocker(id, parent, data), title: name(parent), value: parent });
  const seen = new Set([id]);
  for (const via of seen) {
    for (const { id: child } of waiting.get(via) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      if (child === parent) continue;
      const group = via === id ? "Waiting on this session" : "Waiting indirectly";
      const category = cycle.has(child) ? `${group} · cycle` : group;
      const footer = via === id ? undefined : `via ${Bun.sliceAnsi(name(via), 0, 32, "…")}`;
      options.push({ category, title: name(child), value: child, footer });
    }
  }
  return options.length ? options : back(parent === id ? "No other sessions" : "No linked sessions");
}

function heading(id: string, data: ReturnType<Links>) {
  if (data === undefined) return "Loading links…";
  if (!data || !(data.on.has(id) || data.waiting.has(id))) return "Links";
  const self = data.on.get(id) === id;
  const label = Bun.sliceAnsi(title(data.roots.get(id)!), 0, self ? 40 : 60, "…");
  return self ? `Links · ${label} · waits on itself (cycle)` : `Links · ${label}`;
}

export async function browse(
  picker: Picker,
  open: DialogSelectOptions<string>,
  data: Links,
  origin?: string,
): Promise<string | undefined> {
  const { dialog } = picker.context.ui;
  let next: Promise<string | undefined> | undefined;
  const inspect = async (id: string) => {
    const mine = picker.claim();
    const selected = dialog.select({
      get title() {
        return heading(id, data());
      },
      placeholder: "Search linked sessions…",
      current: "",
      get options() {
        return related(id, data());
      },
    });
    dialog.set({ size: "large" });
    const target = await selected;
    if (!mine()) return;
    if (target && related(id, data()).some(({ value }) => value === target)) return target;
    return browse(picker, open, data, id);
  };
  const selected = dialog.select<string>(
    mergeProps(open, {
      current: origin,
      actions: [
        {
          bind: "ctrl+l",
          title: "Links",
          onTrigger: (id: string) => {
            next = inspect(id);
          },
        },
        ...(open.actions ?? []),
      ],
    }),
  );
  dialog.set({ size: "large" });
  return (await selected) ?? next;
}
