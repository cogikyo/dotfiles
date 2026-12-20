import type { OpenCodeEvent } from "@opencode/client/promise";
import type { SessionApi } from "@opencode/client/promise/api";
import type { Plugin } from "@opencode/plugin";
import { parked } from "../sessions/park.ts";
import { type Forms, hints, review } from "./advice.ts";
import { gemma } from "./gemma.ts";
import { sweep } from "./backstop.ts";
import { Consumer, deskFor, type Host, register } from "./consumer.ts";
import { read } from "./mail.ts";
import type { Receipts } from "./receipts.ts";
import { attach, current } from "./store.ts";
import type { Local } from "./triage.ts";

export type Guards = Pick<Host, "guard" | "reserve" | "authorize" | "cold"> & {
  released(signal: (sessionID: string) => void): () => void;
};
type Fail = (where: string, error: unknown) => void;
const interval = 10_000;
const visibility = new Set([
  "form.cancelled",
  "form.replied",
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
const revisions = new Set(["session.inbox.delivered", "session.execution.succeeded"]);
const types = [
  "form.created",
  "form.cancelled",
  "form.replied",
  "permission.replied",
  "session.synthetic",
  "session.step.started",
  "session.tool.success",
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

function hasForms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & Pick<SessionApi, "form"> {
  return "form" in session;
}

type Services = { emit: () => Promise<unknown>; fail: Fail; guards?: Guards; local?: Local };

type Observer = {
  signal: AbortSignal;
  fail: Fail;
  publishing: Map<string, number>;
  advise(id: string): void;
  changed(): void;
  received(id: string): void;
  reconsider(id: string, eventID?: string): void;
};

function sourceChanged(box: Receipts, id: string, observer: Observer) {
  const targets = box.db
    .query<{ recipient: string }, [string, string]>(`SELECT DISTINCT recipient FROM receipt
    WHERE host=? AND sender=? AND status='pending' AND route NOT IN ('request','completion','notice') LIMIT 32`)
    .all(box.host, id);
  if (targets.length) observer.changed();
  for (const { recipient } of targets) observer.advise(recipient);
}

function receive(box: Receipts, event: Event, observer: Observer) {
  if (event.type === "session.tool.success") {
    const letter = read(event.data.metadata);
    if (letter) observer.advise(letter.to);
    return;
  }
  if (event.type === "form.created") {
    observer.advise(event.data.form.sessionID);
    return;
  }
  const id = event.data.sessionID;
  if (finished.has(event.type)) observer.publishing.delete(id);
  if (event.type === "session.metadata.updated") {
    const wake = parked(event.data.metadata)?.wake;
    if (wake?.kind === "blocked" && wake.request) observer.received(wake.on);
  }
  if (event.type === "session.revert.committed") box.reverted(id);
  if (revisions.has(event.type)) sourceChanged(box, id, observer);
  if (visibility.has(event.type)) observer.changed();
  observer.reconsider(id, event.id);
}

async function watch(ctx: Plugin.Context, box: Receipts, observer: Observer) {
  const { signal } = observer;
  for await (const item of ctx.event.subscribe({ types: [...types], signal })) {
    if (signal.aborted) return;
    if (item.type === "session.synthetic" && !["mail", "mail-repeat"].includes(String(item.data.metadata?.source)))
      continue;
    const { location } = item;
    if (
      location
        ? location.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID
        : current(box.host) !== box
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
      })
      .finally(() => tasks.delete(task));
  }
  const changed = () => {
    if (!signal.aborted) void track("changed", emit());
  };
  return { controller, signal, track, changed, tasks };
}

function desk(ctx: Plugin.Context, box: Receipts) {
  const detach = attach(box);
  const unregister = register(box, ctx.location, {
    forms: async (sessionID) => {
      if (!hasForms(ctx.session)) throw new Error("mail: session forms unavailable");
      return ctx.session.form.list({ sessionID });
    },
    permissions: (sessionID) => ctx.permission.list({ sessionID }),
  });
  const forms: Forms = async (id) => {
    const owner = deskFor(box, id);
    return owner ? owner.forms(id) : [];
  };
  return { unregister, forms, detach };
}

export function connect(ctx: Plugin.Context, box: Receipts, services: Services) {
  const { fail, guards, local = gemma(ctx, fail) } = services;
  const { controller, signal, track, changed, tasks } = lifecycle(services);
  const { unregister, forms, detach } = desk(ctx, box);
  const publishing = new Map<string, number>();
  const consumer = new Consumer(box, {
    cold: (location) => !signal.aborted && guards?.cold(location),
    guard: (target) => (signal.aborted ? "unknown" : (guards?.guard(target) ?? "unknown")),
    authorize: (input) => !signal.aborted && guards?.authorize(input),
    reserve: (input) => (signal.aborted ? undefined : guards?.reserve(input)),
    synthetic: (wake) => ctx.session.synthetic(wake),
    outcome: (root) => ((publishing.get(root) ?? 0) > Date.now() ? "in-flight" : "unknown"),
    hints: (root) => {
      try {
        return hints(box, root);
      } catch (error) {
        fail("related mail", error);
      }
    },
    changed,
  });
  const step = async (event: Parameters<Consumer["step"]>[0]) => {
    const { sessionID, messages } = event;
    publishing.delete(sessionID);
    const before = messages.length;
    const result = await track("step", consumer.step(event, ctx.location));
    if (result) fail("step", result.error);
    if (messages.length > before) publishing.set(sessionID, Date.now() + interval);
  };
  const advise = (id: string) => {
    if (!guards || signal.aborted) return;
    void track(
      "advice",
      review(box, id, { forms, local, signal }).then((warn) => warn && changed()),
    );
  };
  function reconsider(id: string, eventID?: string) {
    if (signal.aborted) return;
    void track("reconcile", consumer.signal(id, eventID));
  }
  function received(id: string) {
    changed();
    reconsider(id);
  }
  const release = guards?.released(reconsider);
  void track("subscription", watch(ctx, box, { signal, fail, publishing, advise, changed, received, reconsider }));
  let sweeping = false;
  function tick() {
    for (const [id, until] of publishing) if (until <= Date.now()) publishing.delete(id);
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
      consumer.sweep(advise).finally(() => {
        sweeping = false;
      }),
    );
  }
  const timer = setInterval(tick, interval);
  tick();
  const close = async () => {
    controller.abort();
    clearInterval(timer);
    release?.();
    unregister();
    detach();
    await Promise.allSettled(tasks);
    box.db.close();
  };
  return { step, received, forms, close };
}
