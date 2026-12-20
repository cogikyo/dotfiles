import { Plugin } from "@opencode/plugin/tui";
import { BoxRenderable, CodeRenderable, TextRenderable, type Renderable } from "@opentui/core";
import { card } from "./card.ts";
import { live } from "./live.ts";
import { parse, type Workflow } from "./parse.ts";
import { sidebar } from "./sidebar.tsx";
import { palette, styled } from "./style.ts";
import { view } from "./view.tsx";

type Room = { width: number };

const inset = 2;
const MAX_DELAY_BYTES = 32 * 1024;

export default Plugin.define({
  id: "workflow",
  setup(context) {
    const room: Room = { width: 80 };
    const failures = new Set<string>();
    context.markdown.registerCodeBlockRenderer("workflow", (token, host) => {
      const fallback = host.defaultRender();
      try {
        return frame(context, parse(token.text, streaming(token.raw, fallback)), room);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!failures.has(message)) {
          failures.add(message);
          context.ui.toast.show({ variant: "error", title: "Workflow card", message });
        }
        return fallback;
      }
    });

    const store = live(context);
    const restore = attachForms(context);
    const session = () => {
      const route = context.ui.router.current();
      return route.type === "session" ? route.sessionID : undefined;
    };
    const overlay = view(context, store);
    const toggle = () => {
      const id = session();
      if (!id) return context.ui.toast.show({ variant: "warning", message: "Open a session to show its workflow" });
      overlay.toggle(id);
    };

    sidebar(context, store, overlay.open);

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "workflow.view",
          title: "Toggle workflow view",
          description: "Show this session's pending workflow proposal or stored progress",
          group: "Session",
          palette: true,
          bind: "<leader>w",
          run: toggle,
        },
      ],
    }));

    return () => {
      restore();
      store.dispose();
    };
  },
});

function streaming(raw: string, fallback: Renderable | null) {
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
  if (!(fallback instanceof CodeRenderable && fallback.streaming && fence)) return false;
  return !new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}\\s*$`).test(raw);
}

function frame(context: Plugin.Context, flow: Workflow, room: Room) {
  const tones = palette(context.theme, context.themeMode);
  const text = new TextRenderable(context.renderer, { width: "100%", wrapMode: "none" });
  let shown = 0;
  const show = (width: number) => {
    if (width === shown) return;
    shown = width;
    text.content = styled(card(flow, width), tones);
  };
  const box = new BoxRenderable(context.renderer, {
    width: "100%",
    flexShrink: 0,
    marginTop: 0,
    backgroundColor: context.theme.background.raised.base,
    paddingTop: 1,
    paddingBottom: 1,
    paddingLeft: inset,
    paddingRight: inset,
    onSizeChange() {
      const width = Math.trunc(this.width) - 2 * inset;
      if (width <= 0) return;
      room.width = width;
      show(width);
    },
  });
  show(room.width);
  box.add(text);
  return box;
}

type Reply = Plugin.Context["data"]["session"]["form"]["reply"];
type Cancel = Plugin.Context["data"]["session"]["form"]["cancel"];
type Listed = NonNullable<ReturnType<Plugin.Context["data"]["session"]["form"]["list"]>>[number];

function offers(listed: Listed | undefined, target: string) {
  return (
    listed?.metadata?.kind === "workflow" &&
    listed.fields.some(
      (field) =>
        field.key === "q0" && field.type === "string" && field.options?.some((option) => option.value === target),
    )
  );
}

async function promptDelay(
  context: Plugin.Context,
  formID: string,
  value?: string,
  description?: string,
): Promise<string | undefined> {
  let gone = false;
  const settled = (event: { readonly data: { readonly id: string } }) => {
    if (event.data.id !== formID) return;
    gone = true;
    context.ui.dialog.clear();
  };
  const offReplied = context.data.on("form.replied", settled);
  const offCancelled = context.data.on("form.cancelled", settled);
  let entered: string | undefined;
  try {
    entered = await context.ui.dialog.prompt({
      title: "Delay workflow",
      description,
      placeholder: "Reason (optional)",
      value,
    });
  } finally {
    offReplied();
    offCancelled();
  }
  if (gone || entered === undefined) return;
  const reason = entered.trim();
  if (!reason) return `delay:${formID}`;
  const encoded = JSON.stringify({ delay: formID, reason });
  if (!reason.isWellFormed() || reason.includes("\0") || Buffer.byteLength(encoded) > MAX_DELAY_BYTES)
    return promptDelay(context, formID, entered, "Use a shorter reason without NUL characters.");
  return encoded;
}

function attachForms(context: Plugin.Context) {
  const forms = context.data.session.form as { reply?: Reply; cancel?: Cancel };
  const native = forms?.reply;
  const cancel = forms?.cancel;
  if (typeof native !== "function" || typeof cancel !== "function") return () => {};
  const dismiss: Cancel = (input, ref) => {
    const target = `dismiss:${input.formID}`;
    const listed = context.data.session.form.list(input.sessionID, ref)?.find((item) => item.id === input.formID);
    if (input.message !== undefined || !offers(listed, target)) return cancel.call(forms, input, ref);
    return native.call(forms, { sessionID: input.sessionID, formID: input.formID, answer: { q0: target } }, ref);
  };
  const active = new Set<string>();
  const wrapped: Reply = async (input, ref) => {
    const target = `delay:${input.formID}`;
    const listed = context.data.session.form.list(input.sessionID, ref)?.find((item) => item.id === input.formID);
    if (!offers(listed, target) || Object.keys(input.answer).length !== 1 || input.answer.q0 !== target)
      return native.call(forms, input, ref);
    if (active.has(input.formID)) return;
    active.add(input.formID);
    try {
      const answer = await promptDelay(context, input.formID);
      if (answer === undefined) return;
      const still = context.data.session.form.list(input.sessionID, ref)?.some((item) => item.id === input.formID);
      if (!still) return;
      return native.call(forms, answer === target ? input : { ...input, answer: { q0: answer } }, ref);
    } finally {
      active.delete(input.formID);
    }
  };
  forms.reply = wrapped;
  forms.cancel = dismiss;
  return () => {
    if (forms.reply === wrapped) forms.reply = native;
    if (forms.cancel === dismiss) forms.cancel = cancel;
  };
}
