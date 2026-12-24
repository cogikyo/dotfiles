import type { Plugin } from "@opencode/plugin/tui";
import { createStore } from "solid-js/store";
import { digest, goable, offered, yes } from "../publish/item.ts";

type Form = NonNullable<ReturnType<Plugin.Context["data"]["session"]["form"]["list"]>>[number];

const [picks, setPicks] = createStore<Record<string, readonly string[]>>({});

export const listed = (form: Form) => (form.metadata?.kind === "workflow" ? (offered(form) ?? []) : []);

const starting = (form: Form) => listed(form).flatMap((item) => (goable(item) && !item.ask ? [item.id] : []));
export const going = (form: Form, id: string) => (picks[form.id] ?? starting(form)).includes(id);

export function flip(form: Form, id: string) {
  const on = !going(form, id);
  const able = listed(form).filter(goable);
  setPicks(
    form.id,
    able.flatMap((item) => ((item.id === id ? on : going(form, item.id)) ? [item.id] : [])),
  );
}

export const forget = (id: string) => setPicks(id, undefined!);

const composed = new WeakMap<Form, { readonly shown: Form; readonly start: string }>();

function compose(form: Form) {
  return composed.getOrInsertComputed(form, () => {
    const [starting, , review] = form.fields;
    if (starting.type !== "string" || review?.type !== "string") return { shown: form, start: "" };
    const start = `start ${crypto.randomUUID()}`;
    const run = { ...starting.options![0], value: start };
    const [recheck, ...rest] = review.options!;
    const options = run.label.endsWith("(Recommended)") ? [run, recheck, ...rest] : [recheck, run, ...rest];
    return { shown: { ...form, fields: [{ ...review, options }] }, start };
  });
}

export const card = (form: Form) => (listed(form).length ? compose(form).shown : form);

export function begin(form: Form, value: string) {
  const items = listed(form);
  if (!items.length || value !== compose(form).start) return;
  const mark = digest({ form: form.id, root: form.sessionID, items });
  const go = items.flatMap(({ id }) => (going(form, id) ? [yes(mark, id)] : []));
  return { start: `start:${mark}`, go: go.length ? go : ["hold"] };
}
