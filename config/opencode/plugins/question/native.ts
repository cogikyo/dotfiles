import type { Plugin } from "@opencode/plugin/tui";
import { createSignal, getListener, type Signal } from "solid-js";
import { begin, card, forget } from "../workflow/go.ts";

type Context = Plugin.Context;
type Host = Context["data"]["session"]["form"];
type Forms = { list: Host["list"]; cancel: Host["cancel"]; reply: Host["reply"] };
type Form = NonNullable<ReturnType<Forms["list"]>>[number];
type Target = Pick<Parameters<Forms["cancel"]>[0], "sessionID" | "formID">;
type Aside = { sessionID: string; kind: string } & (
  | { state: "show" | "committing" }
  | { state: "undo"; timer: ReturnType<typeof setTimeout> }
);
type View = {
  list: Host["list"];
  hidden: (form: Form) => Aside | undefined;
  show: (id: string) => void;
  retire?: () => void;
};

const UNDO_MS = 5_000;
const HANDOFF_MS = 500;

const composed = (form: Form) => (form.metadata?.kind === "publish" && form.metadata.offer === 2 ? [] : [card(form)]);

const key = Symbol.for("opencode.question.projection");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<Forms, Signal<View | undefined>> };
const channels = (shared[key] ??= new WeakMap());

function projection(forms: Forms) {
  return channels.getOrInsertComputed(forms, () => createSignal<View | undefined>(undefined, { equals: false }));
}

export function activeForm(forms: Host, sessionID: string, reveal?: string) {
  const [current] = projection(forms);
  const view = current();
  return forms.list(sessionID)?.find((row) => row.id === reveal || !view?.hidden(row));
}

export function showForm(forms: Host, id: string) {
  const [current] = projection(forms);
  current()?.show(id);
}

function family(session: Context["data"]["session"], sessionID: string) {
  if (session.get(sessionID)?.parentID) return [];
  return [...new Set([sessionID, ...session.family(sessionID)])];
}

function project(forms: Forms, view: View) {
  const [current, set] = projection(forms);
  const composers = new WeakSet<object>();
  const applied = new WeakSet<Aside>();
  const read: Forms["list"] = (id, ref) => {
    const rows = view.list.call(forms, id, ref);
    const memo = getListener();
    if (!memo?.pure) return rows;
    if (id === "global" && ref) {
      if (memo.value === undefined || Array.isArray(memo.value)) {
        current();
        composers.add(memo);
      }
    }
    if (ref || id === "global" || !composers.has(memo) || current() !== view) return rows;
    if (!Array.isArray(memo.value)) return rows?.map(card);
    return rows?.flatMap((row) => {
      const item = view.hidden(row);
      if (!item) return composed(row);
      applied.add(item);
      return [];
    });
  };
  current()?.retire?.();
  forms.list = read;
  set(view);
  return {
    mount: () => set(view),
    applied,
    dispose(stop: () => void, disable: () => void) {
      view.retire = stop;
      setTimeout(() => {
        if (current() !== view) return;
        stop();
        set(undefined);
        if (forms.list === read) forms.list = view.list;
        disable();
      }, HANDOFF_MS);
    },
  };
}

async function legacy(context: Context, form: Form) {
  const tool = form.metadata?.tool;
  if (!tool || typeof tool !== "object" || !("messageID" in tool) || !("id" in tool)) return false;
  const { messageID, id } = tool;
  if (typeof messageID !== "string" || typeof id !== "string") return false;
  const message =
    context.data.session.message.get(form.sessionID, messageID) ??
    (await context.client.session.message.get({ sessionID: form.sessionID, messageID }));
  return (
    message.type === "assistant" &&
    message.content.some((part) => part.type === "tool" && part.id === id && part.name === "question")
  );
}

function offers(form: Form, target: string) {
  return form.fields.some(
    (field) =>
      field.key === "q0" && field.type === "string" && field.options?.some((option) => option.value === target),
  );
}

function dismissal(form: Form) {
  switch (form.metadata?.kind) {
    case "workflow":
      return `dismiss:${form.id}`;
    case "done":
      return "keep";
    case "park":
      return form.metadata.version === 2 ? `decline:${form.id}` : "decline";
  }
}

function visibility(context: Context) {
  const [aside, update] = context.storage.memory<Record<string, Aside>>("forms", { initial: {} });
  const hidden = (form: Form) => {
    const item = aside[form.id];
    if (item?.sessionID === form.sessionID && item.kind === form.metadata?.kind) return item;
  };
  const put = (id: string, item?: Aside) => {
    const previous = aside[id];
    if (previous?.state === "undo") clearTimeout(previous.timer);
    update((items) => {
      if (item) items[id] = item;
      else delete items[id];
    });
  };
  const supersede = ({ data }: { data: { sessionID: string } }) => {
    for (const [id, { sessionID, kind, state }] of Object.entries(aside))
      if (state === "undo" && sessionID === data.sessionID) put(id, { sessionID, kind, state: "show" });
  };
  const disable = () => {
    for (const [id, { kind }] of Object.entries(aside)) if (kind === "done" || kind === "park") put(id);
  };
  return { hidden, put, supersede, disable };
}

function shelf(context: Context, forms: Forms) {
  const { session } = context.data;
  const [current] = projection(forms);
  const list = current()?.list ?? forms.list;
  const { hidden, put, supersede, disable } = visibility(context);
  const show = (id: string) => put(id);
  const view = project(forms, { list, hidden, show });
  const pending = ({ sessionID, formID }: Target, ref?: Parameters<Forms["list"]>[1]) =>
    list.call(forms, sessionID, ref)?.find((row) => row.id === formID);
  let active = true;

  const expire = (form: Form, commit: () => Promise<void>) => {
    const { id, sessionID } = form;
    const row = pending({ sessionID, formID: id });
    if (!row) return show(id);
    const item = hidden(row);
    if (item?.state !== "undo") return;
    const kind = item.kind;
    if (current()?.retire || session.status(sessionID) === "running" || session.pending.list(sessionID).length)
      return put(id, { sessionID, kind, state: "show" });
    put(id, { sessionID, kind, state: "committing" });
    void commit()
      .then(() => show(id))
      .catch((error: unknown) => {
        if (hidden(form)?.state !== "committing") return;
        put(id, { sessionID, kind, state: "show" });
        context.ui.toast.show({ title: "Couldn’t dismiss", message: String(error), variant: "error" });
      });
  };

  const verify = (form: Form) => {
    const item = hidden(form);
    if (!active || !item || view.applied.has(item)) return;
    show(form.id);
    context.ui.toast.show({ message: "Can’t hide this card. It’s still open.", variant: "warning" });
  };
  const hide = (form: Form, commit: () => Promise<void>) => {
    const { id, sessionID } = form;
    const kind = form.metadata?.kind;
    if (!active || typeof kind !== "string" || hidden(form)) return;
    if (kind === "done" || kind === "park")
      put(id, { sessionID, kind, state: "undo", timer: setTimeout(() => expire(form, commit), UNDO_MS) });
    else put(id, { sessionID, kind, state: "show" });
    queueMicrotask(() => verify(form));
  };
  const cards = (sessionID: string) =>
    family(session, sessionID).flatMap(
      (id) =>
        list.call(forms, id)?.filter((form) => {
          const item = hidden(form);
          return item && item.state !== "committing";
        }) ?? [],
    );

  return {
    pending,
    hidden,
    hide,
    show,
    supersede,
    cards,
    mount: (sessionID: string) => {
      view.mount();
      queueMicrotask(() => cards(sessionID).forEach(verify));
    },
    dispose: (stop: () => void) => {
      active = false;
      view.dispose(stop, disable);
    },
  };
}

function sync(context: Context, sessionID: string) {
  const { form } = context.data.session;
  form.invalidate(sessionID);
  void form.sync(sessionID).catch((error: unknown) => console.error("question: form sync failed", error));
}

export function native(context: Context, promptDelay: (context: Context, id: string) => Promise<string | undefined>) {
  const { session } = context.data;
  const forms: Forms = session.form;
  const { cancel, reply } = forms;
  const { hide, hidden, pending, show, mount, cards, supersede, dispose } = shelf(context, forms);
  const delaying = new Set<string>();
  const dismiss: Forms["cancel"] = async (input, ref) => {
    const pass = () => cancel.call(forms, input, ref);
    const form = pending(input, ref);
    if (!form || input.message !== undefined || input.sessionID === "global") return pass();
    if (form.metadata?.kind === "question") {
      if (!(await legacy(context, form))) return pass();
      if (!pending(input, ref)) return;
    } else {
      const target = dismissal(form);
      if (!target || !offers(form, target)) return pass();
    }
    hide(form, pass);
  };
  const answer: Forms["reply"] = async (input, ref) => {
    const pass = () => reply.call(forms, input, ref);
    const form = pending(input, ref);
    const { q0 } = input.answer;
    if (!form || input.sessionID === "global" || Object.keys(input.answer).length !== 1 || typeof q0 !== "string")
      return pass();
    if (q0 === dismissal(form) && offers(form, q0)) return hide(form, pass);
    const start = begin(form, q0);
    if (start) return reply.call(forms, { ...input, answer: start }, ref);
    if (form.metadata?.kind !== "workflow" || q0 !== `delay:${form.id}` || !offers(form, q0)) return pass();
    if (delaying.has(form.id)) return;
    delaying.add(form.id);
    try {
      const value = await promptDelay(context, form.id);
      if (value === undefined || !pending(input, ref)) return;
      return reply.call(forms, { ...input, answer: { q0: value } }, ref);
    } finally {
      delaying.delete(form.id);
    }
  };
  if (typeof cancel === "function" && typeof reply === "function") {
    forms.cancel = dismiss;
    forms.reply = answer;
  }
  const off = [
    context.data.on("form.created", ({ data: { form }, location }) => {
      if (!location && form.metadata?.kind === "workflow" && form.sessionID !== "global") sync(context, form.sessionID);
    }),
    ...(["form.cancelled", "form.replied"] as const).map((event) =>
      context.data.on(event, ({ data: { id } }) => {
        show(id);
        forget(id);
      }),
    ),
    context.data.on("session.inbox.enqueued", supersede),
    context.data.on("session.execution.started", supersede),
  ];
  const route = context.ui.router.current();
  if (route.type === "session" && session.get(route.sessionID)) sync(context, route.sessionID);
  return {
    show,
    hidden,
    mount,
    cards,
    dispose() {
      if (forms.cancel === dismiss) forms.cancel = cancel;
      if (forms.reply === answer) forms.reply = reply;
      dispose(() => off.forEach((stop) => stop()));
    },
  };
}

export type Native = ReturnType<typeof native>;
