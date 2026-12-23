import type { OpenCodeEvent } from "@opencode/client/promise";
import type { SessionApi } from "@opencode/client/promise/api";
import type { Plugin } from "@opencode/plugin";
import { parked } from "../sessions/park.ts";
import { clearOfCards, deciding, follows, released, reserve, yields } from "./admission.ts";
import { type Forms, hints, review } from "./advice.ts";
import { gemma } from "./gemma.ts";
import { helium } from "./judge.ts";
import { sweep } from "./backstop.ts";
import { Consumer, deskFor, type Host, register } from "./consumer.ts";
import { read } from "./mail.ts";
import { type Receipts, root as endpoint } from "./receipts.ts";
import type { Load } from "./rpc.ts";
import { attach, current, located } from "./store.ts";
import type { Local } from "./triage.ts";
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

function settle(box: Receipts, root: string, event: Event) {
  for (const [attempt, entry] of publishing)
    if (entry.box.host === box.host && entry.root === root && follows(event, entry.through)) publishing.delete(attempt);
}

function hasForms(session: Plugin.Context["session"]): session is Plugin.Context["session"] & Pick<SessionApi, "form"> {
  return "form" in session;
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
      const owner = input.route === "request" ? row.mail.from : input.sessionID;
      const park = parked(endpoint(db, owner).metadata);
      return (
        !!park?.checkpoint?.startsWith(`msg_park_${owner}_`) &&
        park.at === input.generation &&
        park.wake.kind === "blocked" &&
        park.wake.request === (input.route === "request" ? input.receipt : row.mail.replyTo)
      );
    },
    cold: async ({ sessionID }) => {
      if (!hasForms(ctx.session)) return false;
      return (await ctx.session.form.list({ sessionID })).length === 0;
    },
    released,
  };
}

type Services = { emit: () => Promise<unknown>; fail: Fail; guards?: Guards; local?: Local };

type Observer = {
  signal: AbortSignal;
  fail: Fail;
  advise(id: string): void;
  changed(): void;
  received(id: string): void;
  reconsider(id: string, eventID?: string, reason?: "synthetic"): void;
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
  if (finished.has(event.type)) settle(box, id, event);
  if (event.type === "session.metadata.updated") {
    const wake = parked(event.data.metadata)?.wake;
    if (wake?.kind === "blocked" && wake.request) observer.received(wake.on);
  }
  if (event.type === "session.revert.committed") box.reverted(id);
  if (revisions.has(event.type)) sourceChanged(box, id, observer);
  if (visibility.has(event.type)) observer.changed();
  observer.reconsider(id, event.id, event.type === "session.synthetic" ? "synthetic" : undefined);
}

async function watch(ctx: Plugin.Context, box: Receipts, observer: Observer) {
  const { signal } = observer;
  for await (const item of ctx.event.subscribe({ types: [...types], signal })) {
    if (signal.aborted) return;
    if (item.type === "session.synthetic" && !["mail", "mail-repeat"].includes(String(item.data.metadata?.source)))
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
  const { unregister, forms, detach } = desk(ctx, box, reconsider);
  const consumer = new Consumer(box, {
    cold: (target) => !signal.aborted && guards?.cold(target),
    clearOfCards: (db, id, scope) => !signal.aborted && !!guards && guards.clearOfCards(db, id, scope),
    guard: (target, owned) => (signal.aborted ? "unknown" : (guards?.guard(target, owned) ?? "unknown")),
    authorize: (input, db, row) => !signal.aborted && guards?.authorize(input, db, row),
    reserve: (input) => (signal.aborted ? undefined : guards?.reserve(input)),
    synthetic: (wake) => ctx.session.synthetic(wake),
    ...publication(box),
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
    const result = await track("step", consumer.step(event, ctx.location));
    if (result) fail("step", result.error);
  };
  const advise = (id: string) => {
    if (!guards || signal.aborted) return;
    void track(
      "advice",
      review(box, id, { forms, local, signal }).then((warn) => warn && changed()),
    );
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
      assess(box, judge, signal, reconsider).finally(() => {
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
  const release = guards?.released((id) => {
    if (!signal.aborted && current(box.host) === box) reconsider(id);
  });
  void track("subscription", watch(ctx, box, { signal, fail, advise, changed, received, reconsider }));
  let sweeping = false;
  function tick() {
    for (const [id, entry] of publishing) if (entry.until <= Date.now()) publishing.delete(id);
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
  const timer = setInterval(() => {
    tick();
    if (current(box.host) === box) weigh();
  }, interval);
  tick();
  const close = async () => {
    controller.abort();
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
  return { step, forms, load, close };
}
