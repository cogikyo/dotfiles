import type { OpenCodeEvent } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { offers } from "../publish/pending.ts";
import { parked } from "../sessions/park.ts";
import { permitted } from "../sessions/snooze/proof.ts";
import { clearOfCards, deciding, follows, released, reserve, yields } from "./admission.ts";
import { helium } from "./judge.ts";
import { sweep } from "./backstop.ts";
import { Consumer, type Host, register } from "./consumer.ts";
import { type Receipts, root as endpoint } from "./receipts.ts";
import type { Load } from "./rpc.ts";
import { attach, current, located, opened } from "./store.ts";
import { assess } from "./verdicts.ts";

export type Guards = Pick<Host, "guard" | "reserve" | "authorize" | "cold" | "clearOfCards"> & {
  released(signal: (sessionID: string) => void): () => void;
};
type Fail = (where: string, error: unknown) => void;
const interval = 10_000;
type Publication = { box: Receipts; root: string; through: number; until: number };
declare global {
  var mailPublications: Map<string, Publication> | undefined;
}
const publishing = (globalThis.mailPublications ??= new Map<string, Publication>());

function publication(box: Receipts): Pick<Host, "publishing" | "outcome"> {
  return {
    publishing(root, through, messages) {
      const entry = { box, root, through, until: Date.now() + interval };
      for (const { metadata } of messages)
        publishing.set("intake" in metadata ? metadata.intake : metadata.attempt, entry);
    },
    outcome(root, attempt) {
      const entry = publishing.get(attempt);
      return entry && entry.box.host === box.host && entry.root === root && entry.until > Date.now()
        ? "in-flight"
        : "unknown";
    },
  };
}
const visibility = new Set([
  "form.cancelled",
  "form.replied",
  "session.inbox.cancelled",
  "session.renamed",
  "session.deleted",
  "session.archived",
  "session.unarchived",
  "session.revert.committed",
]);
const finished = new Set([
  "session.step.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
]);
const types = [
  "form.cancelled",
  "form.replied",
  "permission.replied",
  "session.synthetic",
  "session.step.started",
  "session.compaction.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.metadata.updated",
  "session.moved",
  "session.renamed",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "session.revert.cleared",
  "session.revert.committed",
] as const;
type Event = Extract<OpenCodeEvent, { type: (typeof types)[number] }>;

function settle(box: Receipts, root: string, event: Event) {
  for (const [attempt, entry] of publishing)
    if (entry.box.host === box.host && entry.root === root && follows(event, entry.through)) publishing.delete(attempt);
}

export function decisions(ctx: Plugin.Context): Guards {
  const file = located(ctx.app.channel);
  return {
    guard: ({ sessionID }, owned) => {
      const open = deciding(owned ? file : undefined, sessionID);
      if (!open) return "clear";
      return yields(file, sessionID) ? "review" : "open";
    },
    reserve: ({ sessionID, urgent }) => reserve(file, sessionID, urgent),
    clearOfCards,
    authorize: (input, db, row) => {
      if (row.route === "snooze" || row.route === "result") return permitted(db, row);
      const owner = input.route === "request" ? row.mail.from : input.sessionID;
      const park = parked(endpoint(db, owner).metadata);
      return (
        !!park?.checkpoint?.startsWith(`msg_park_${owner}_`) &&
        park.at === input.generation &&
        park.wake.kind === "blocked" &&
        park.wake.request === (input.route === "request" ? input.receipt : row.mail.replyTo)
      );
    },
    cold: async ({ sessionID }) => (await ctx.session.form.list({ sessionID })).length === 0,
    released,
  };
}

type Services = { emit: () => Promise<unknown>; fail: Fail; guards?: Guards };

type Observer = {
  signal: AbortSignal;
  fail: Fail;
  changed(): void;
  received(id: string): void;
  reconsider(id: string, eventID?: string, reason?: "synthetic"): void;
};

const unreceipted = `
  SELECT 1 FROM session_message WHERE id=? AND type='synthetic'
    AND data ->> '$.metadata.source'='mail' AND json_type(data,'$.metadata.intake') IS NULL`;

const shows = (box: Receipts, event: Event) =>
  visibility.has(event.type) ||
  (event.type === "session.inbox.delivered" &&
    opened(box.host, (db) => !!db.query(unreceipted).get(event.data.inboxID)));

function receive(box: Receipts, event: Event, observer: Observer) {
  const id = event.data.sessionID;
  if (finished.has(event.type)) settle(box, id, event);
  if (event.type === "session.metadata.updated") {
    const wake = parked(event.data.metadata)?.wake;
    if (wake?.kind === "blocked" && wake.request) observer.received(wake.on);
  }
  if (event.type === "session.revert.committed") box.reverted(id);
  if (shows(box, event)) observer.changed();
  observer.reconsider(id, event.id, event.type === "session.synthetic" ? "synthetic" : undefined);
}

async function watch(ctx: Plugin.Context, box: Receipts, observer: Observer) {
  const { signal } = observer;
  for await (const item of ctx.event.subscribe({ types: [...types], signal })) {
    if (signal.aborted) return;
    if (
      item.type === "session.synthetic" &&
      !["mail", "mail-repeat"].includes(String(item.data.metadata?.source)) &&
      !(item.data.metadata?.source === "commons" && item.data.metadata.form === "alert")
    )
      continue;
    const { location } = item;
    if (
      location &&
      (location.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID)
    )
      continue;
    try {
      receive(box, item, observer);
    } catch (error) {
      observer.fail("event", error);
    }
  }
  if (!signal.aborted) throw new Error("mail: event stream ended");
}

function lifecycle({ emit, fail }: Services) {
  const controller = new AbortController();
  const { signal } = controller;
  const tasks = new Set<Promise<unknown>>();
  function track<T>(stage: string, task: Promise<T>) {
    tasks.add(task);
    return task
      .catch((error: unknown) => {
        if (!signal.aborted) fail(stage, error);
        return undefined;
      })
      .finally(() => tasks.delete(task));
  }
  const changed = () => {
    if (!signal.aborted) void track("changed", emit());
  };
  return { controller, signal, track, changed, tasks };
}

function desk(ctx: Plugin.Context, box: Receipts, ready: (id: string) => void) {
  const detach = attach(box);
  const unregister = register(box, ctx.location, {
    ready,
    forms: (sessionID) => ctx.session.form.list({ sessionID }),
    permissions: (sessionID) => ctx.permission.list({ sessionID }),
  });
  return { unregister, detach };
}

export function connect(ctx: Plugin.Context, box: Receipts, services: Services) {
  const { fail, guards } = services;
  const { controller, signal, track, changed, tasks } = lifecycle(services);
  const { unregister, detach } = desk(ctx, box, reconsider);
  const consumer = new Consumer(box, {
    cold: (target) => !signal.aborted && guards?.cold(target),
    clearOfCards: (db, id, scope) => !signal.aborted && !!guards && guards.clearOfCards(db, id, scope),
    guard: (target, owned) => (signal.aborted ? "unknown" : (guards?.guard(target, owned) ?? "unknown")),
    authorize: (input, db, row) => !signal.aborted && guards?.authorize(input, db, row),
    reserve: (input) => (signal.aborted ? undefined : guards?.reserve(input)),
    synthetic: (wake) => {
      const entry = offers.get(wake.sessionID);
      if (entry) entry.stays = true;
      return ctx.session.synthetic(wake);
    },
    ...publication(box),
    changed,
  });
  const step = async (event: Parameters<Consumer["step"]>[0]) => {
    const result = await track("step", consumer.step(event, ctx.location));
    if (result) fail("step", result.error);
  };
  function reconsider(id: string, eventID?: string, reason?: "synthetic") {
    if (signal.aborted) return;
    void track("reconcile", consumer.signal(id, eventID, reason));
  }
  const judge = helium(ctx);
  let judging = false;
  function weigh() {
    if (judging || !guards || signal.aborted) return;
    judging = true;
    void track(
      "judge",
      assess(box, judge, consumer, { signal, wake: reconsider }).finally(() => {
        judging = false;
      }),
    );
  }
  function received(id: string, wake = true) {
    changed();
    if (!wake) return;
    reconsider(id);
    weigh();
  }
  box.received = received;
  box.alert = reconsider;
  if (guards) box.feedback = (mail) => track("receipt", consumer.feedback(mail));
  const release = guards?.released((id) => {
    if (!signal.aborted && current(box.host) === box) reconsider(id);
  });
  void track("subscription", watch(ctx, box, { signal, fail, changed, received, reconsider }));
  let sweeping = false;
  function tick() {
    for (const [id, entry] of publishing) if (entry.until <= Date.now()) publishing.delete(id);
    if (!signal.aborted) box.upgrade();
    if (!signal.aborted && box.backlog.size) {
      try {
        if (box.catchUp()) changed();
      } catch (error) {
        fail("background verification", error);
      }
    }
    if (signal.aborted || current(box.host) !== box) return;
    sweep();
    if (sweeping) return;
    sweeping = true;
    void track(
      "backstop",
      consumer.sweep().finally(() => {
        sweeping = false;
      }),
    );
  }
  const timer = setInterval(() => {
    tick();
    if (current(box.host) === box) weigh();
  }, interval);
  tick();
  const close = async () => {
    controller.abort();
    box.alert = undefined;
    box.feedback = undefined;
    clearInterval(timer);
    release?.();
    unregister();
    detach();
    await Promise.allSettled(tasks);
    for (const [id, entry] of publishing) if (entry.box === box) publishing.delete(id);
    box.db.close();
  };
  const load = (input: Load) => {
    const task = consumer.load(input, ctx.location);
    tasks.add(task);
    return task.finally(() => tasks.delete(task));
  };
  return { step, load, close };
}
