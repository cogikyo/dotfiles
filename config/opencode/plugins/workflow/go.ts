import type { Plugin } from "@opencode/plugin/tui";
import { createStore } from "solid-js/store";
import { digest, goable, offered, yes } from "../publish/item.ts";
import { looks } from "./stake.ts";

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

const composed = new WeakMap<Form, { readonly shown: Form; readonly starts: Map<string, string> }>();

function compose(form: Form) {
  return composed.getOrInsertComputed(form, () => {
    const starts = new Map<string, string>();
    const review = form.fields.at(-1);
    if (review?.type !== "string" || review.key !== "q0" || !review.options) return { shown: form, starts };
    const start = form.fields[0];
    const buttons = start.type === "string" && start.key === "start" && listed(form).length ? start.options : undefined;
    const options = [...(buttons ?? []), ...review.options];
    const lock = options.find((option) => option.value.startsWith("focus:"));
    if (!buttons && !lock) return { shown: form, starts };
    const recommended = options.findIndex((option) => option.label.endsWith(" (Recommended)"));
    if (recommended > 0) options.unshift(...options.splice(recommended, 1));
    const field = {
      ...review,
      ...(lock && { description: "Lock in starts Focus" }),
      options: options.map((option) => {
        const label = option === lock ? `${looks.focus.glyph} ${option.label}` : option.label;
        if (!buttons?.includes(option)) return { value: option.value, label };
        const value = `start ${crypto.randomUUID()}`;
        starts.set(value, option.value);
        return { value, label };
      }),
    };
    return { shown: { ...form, fields: [field] }, starts };
  });
}

export const card = (form: Form) => (form.metadata?.kind === "workflow" ? compose(form).shown : form);

export function begin(form: Form, value: string) {
  const items = listed(form);
  if (!items.length) return;
  const start = compose(form).starts.get(value);
  if (!start) return;
  const mark = digest({ form: form.id, root: form.sessionID, items });
  const go = items.flatMap(({ id }) => (going(form, id) ? [yes(mark, id)] : []));
  return { start, go: go.length ? go : ["hold"] };
}
