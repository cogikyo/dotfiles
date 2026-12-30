import type { Plugin } from "@opencode/plugin/tui";
import { createSignal } from "solid-js";

export type Context = Plugin.Context;
export type Session = ReturnType<Context["data"]["session"]["list"]>[number];
export type Source = ReturnType<typeof source>;
type Roots = Map<string, Session>;
type Change = (roots: Roots) => boolean;
type Apply = (id: string, change: Change) => void;

const LIMIT = 10_000;

export const message = (error: unknown) => (error instanceof Error ? error.message : JSON.stringify(error));

const index = (list: Session[]): Roots => new Map(list.filter((row) => !row.parentID).map((row) => [row.id, row]));

function changes(
  events: Context["data"],
  apply: Apply,
  add: (id: string) => Promise<void>,
  drop: (id: string) => void,
) {
  const update = (id: string, updated: number, fields: Partial<Session>, time?: Partial<Session["time"]>) =>
    apply(id, (rows) => {
      const session = rows.get(id);
      if (!session) return false;
      rows.set(id, { ...session, ...fields, time: { ...session.time, updated, ...time } });
      return true;
    });
  return [
    events.on("session.created", ({ data }) => {
      if (!data.parentID) void add(data.sessionID);
    }),
    events.on("session.forked", ({ data }) => void add(data.sessionID)),
    events.on("session.deleted", ({ data }) => drop(data.sessionID)),
    events.on("session.renamed", ({ data, created }) => update(data.sessionID, created, { title: data.title })),
    events.on("session.metadata.updated", ({ data, created }) =>
      update(data.sessionID, created, { metadata: data.metadata }),
    ),
    events.on("session.moved", ({ data: { sessionID, location, projectID, subpath }, created }) =>
      update(sessionID, created, { location, projectID, subpath }),
    ),
    events.on("session.archived", ({ data, created }) => update(data.sessionID, created, {}, { archived: created })),
    events.on("session.unarchived", ({ data, created }) =>
      update(data.sessionID, created, {}, { archived: undefined }),
    ),
    events.on("session.execution.started", ({ data, created }) =>
      update(data.sessionID, created, {}, { busy: created }),
    ),
    ...(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const).map(
      (type) =>
        events.on(type, ({ data, created }) => {
          if ("reason" in data && data.reason === "shutdown") return;
          update(data.sessionID, created, {}, { idle: created });
        }),
    ),
  ];
}

export function source(context: Context) {
  let roots = index(context.data.session.list());
  const [loaded, publish] = createSignal(roots, { equals: false });
  const adding = new Map<string, Change[]>();
  let pending: { controller: AbortController; changes: Change[]; ready: Promise<void> } | undefined;
  let warm = false;

  const refresh = async (signal: AbortSignal, edits: Change[]) => {
    try {
      const page = await context.client.session.list({ limit: LIMIT, order: "desc", parentID: null }, { signal });
      if (signal.aborted) return;
      roots = index(page.data);
      for (const change of edits) change(roots);
      publish(roots);
    } catch (error) {
      if (signal.aborted) return;
      warm = false;
      context.ui.toast.show({ title: "Could not refresh sessions", message: message(error), variant: "error" });
    } finally {
      if (!signal.aborted) pending = undefined;
    }
  };
  const load = () => {
    if (pending) return pending.ready;
    if (warm) return Promise.resolve();
    warm = true;
    const controller = new AbortController();
    const edits: Change[] = [];
    const ready = refresh(controller.signal, edits);
    pending = { controller, changes: edits, ready };
    return ready;
  };
  const reconnect = () => {
    adding.clear();
    pending?.controller.abort();
    pending = undefined;
    warm = false;
    void load();
  };
  const apply: Apply = (id, change) => {
    pending?.changes.push(change);
    adding.get(id)?.push(change);
    if (change(roots)) publish(roots);
  };
  const add = async (sessionID: string) => {
    const edits: Change[] = [];
    adding.set(sessionID, edits);
    const session = await context.client.session.get({ sessionID }).catch(() => undefined);
    if (adding.get(sessionID) !== edits) return;
    adding.delete(sessionID);
    if (!session) {
      warm = false;
      return;
    }
    if (session.parentID) return;
    apply(sessionID, (rows) => {
      rows.set(sessionID, session);
      for (const edit of edits) edit(rows);
      return true;
    });
  };
  const drop = (id: string) => {
    adding.delete(id);
    apply(id, (rows) => rows.delete(id));
  };

  return {
    loaded: () => [...loaded().values()],
    find: (id: string) => roots.get(id),
    load,
    drop,
    watch() {
      const events = context.data;
      const offs = [events.on("server.connected", reconnect), ...changes(events, apply, add, drop)];
      return () => {
        adding.clear();
        pending?.controller.abort();
        offs.forEach((off) => off());
      };
    },
  };
}
