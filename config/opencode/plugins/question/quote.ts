import { TextareaRenderable, type Renderable } from "@opentui/core";
import { createMemo, createSignal, onCleanup } from "solid-js";
import { prompts } from "../statusline/prompt.ts";
import { required, type LiveStore, type Reply } from "./live.ts";
import { caps, type Row } from "./rpc.ts";
import type { Context } from "./sidebar.tsx";

type Target = Pick<Row, "id" | "header">;
type Draft = {
  header: string;
  text: string;
  cursor: number;
  marks: ReturnType<TextareaRenderable["extmarks"]["getAll"]>;
};
type Composer = {
  owner?: Target;
  drafts: Record<string, Draft>;
};

function read(editor: TextareaRenderable, header: string): Draft {
  return { header, text: editor.plainText, cursor: editor.cursorOffset, marks: editor.extmarks.getAll() };
}

function restore(editor: TextareaRenderable, draft?: Draft) {
  editor.clearSelection();
  editor.setText(draft?.text ?? "");
  if (!draft) return;
  for (const mark of draft.marks) editor.extmarks.create(mark);
  editor.onContentChange?.({});
  editor.cursorOffset = draft.cursor;
}

function unchanged(editor: TextareaRenderable, draft: Draft) {
  if (editor.isDestroyed || editor.plainText !== draft.text) return false;
  const marks = editor.extmarks.getAll();
  return marks.length === draft.marks.length && marks.every((mark, i) => mark.id === draft.marks[i].id);
}

function image(data: unknown) {
  if (!data || typeof data !== "object" || !("file" in data)) return;
  const file = data.file;
  if (!file || typeof file !== "object" || !("uri" in file) || typeof file.uri !== "string") return;
  if (/^data:image\/(?:png|jpeg|webp);base64,/u.test(file.uri)) return { uri: file.uri };
}

function content(editor: TextareaRenderable, draft: Draft): Reply {
  const images: { uri: string }[] = [];
  let text = draft.text;
  for (const mark of draft.marks.toSorted((a, b) => b.start - a.start)) {
    const data: unknown = mark.data;
    const start = editor.getTextRange(0, mark.start).length;
    const end = editor.getTextRange(0, mark.end).length;
    let replacement = "";
    if (data && typeof data === "object" && "pasted" in data && typeof data.pasted === "string") {
      replacement = data.pasted;
    } else {
      const attached = image(data);
      if (!attached) throw new Error("Replies support text and PNG, JPEG or WebP images only.");
      images.unshift(attached);
    }
    text = text.slice(0, start) + replacement + text.slice(end);
  }
  text = text.trim();
  if (Array.from(text).length > caps.answer) throw new Error(`Shorten the reply to ${caps.answer} characters.`);
  if (images.length > caps.images) throw new Error(`Attach up to ${caps.images} images.`);
  return { ...(text && { text }), ...(images.length && { images }) };
}

function chatEditor(anchor: Renderable) {
  if (!anchor.parent) return;
  for (const node of prompts(anchor.parent)) {
    if (!(node instanceof TextareaRenderable) || node.isDestroyed) continue;
    if ("role" in node.traits && node.traits.role === "prompt") return node;
  }
}

function usable(input?: TextareaRenderable): input is TextareaRenderable {
  return !!input?.focused && !input.isDestroyed && input.traits.status !== "SHELL";
}

function drafts(context: Context, store: LiveStore, sessionID: string, pending: () => boolean) {
  const [state, update] = context.storage.memory<Composer>(`reply.${sessionID}`, { initial: { drafts: {} } });
  const [editor, setEditor] = createSignal<TextareaRenderable>();
  const [explicit, setExplicit] = createSignal<string>();
  const active = () => store.active(sessionID).row;
  const open = createMemo(() => store.open(sessionID));
  const orphan = createMemo(() => Object.keys(state.drafts).find((id) => id && !open().some((row) => row.id === id)));
  const attached = (row: Row) => state.owner?.id === row.id;
  const stale = () => (state.owner && !open().some((row) => attached(row)) ? state.owner : undefined);

  const switchTo = (input: TextareaRenderable, target?: Target) => {
    if (target?.id === state.owner?.id) return;
    const from = state.owner?.id ?? "";
    const to = target?.id ?? "";
    const saved = read(input, state.owner?.header ?? "");
    const next = state.drafts[to];
    update((s) => {
      if (saved.text) s.drafts[from] = saved;
      delete s.drafts[to];
      s.owner = target && { id: target.id, header: target.header };
    });
    restore(input, next);
  };

  const attach = (anchor: Renderable) => {
    anchor.onLifecyclePass = () => {
      const input = chatEditor(anchor);
      setEditor(input);
      if (!usable(input) || pending() || !store.loaded(sessionID)) return;
      const row = active();
      if (explicit() && explicit() !== row?.id) setExplicit(undefined);
      if (stale() && input.plainText) return;
      switchTo(
        input,
        row && (required(row) || explicit() === row.id || (attached(row) && input.plainText)) ? row : undefined,
      );
    };
    context.renderer.registerLifecyclePass(anchor);
    onCleanup(() => {
      anchor.onLifecyclePass = null;
      context.renderer.unregisterLifecyclePass(anchor);
    });
  };

  return {
    editor,
    active,
    attached,
    attach,
    stale,
    waiting: createMemo(() => open().filter(required)),
    owner: () => state.owner,
    detach: () => {
      const input = editor();
      if (input && !input.isDestroyed) switchTo(input);
    },
    reply: (row: Row) => {
      const input = editor();
      if (!usable(input)) return context.ui.toast.show({ message: "Chat input is not active.", variant: "warning" });
      const target = attached(row) ? undefined : row;
      if (target) store.select(sessionID, row.id);
      setExplicit(target?.id);
      switchTo(input, target);
    },
    unsent: () => {
      const id = orphan();
      const header = id && state.drafts[id]?.header;
      return id && header ? { id, header } : undefined;
    },
    recover: (target: Target) => {
      const input = editor();
      if (usable(input) && !pending()) switchTo(input, target);
    },
  };
}

export function replies(context: Context, store: LiveStore, sessionID: string) {
  const [pending, setPending] = createSignal(false);
  const draft = drafts(context, store, sessionID, pending);
  const warn = (message: string) => context.ui.toast.show({ message, variant: "warning" });
  const send = async (row: Row, choices = store.picked(sessionID, row.id)) => {
    if (pending() || draft.active()?.id !== row.id || row.state !== "open") return;
    const input = draft.attached(row) ? draft.editor() : undefined;
    if (draft.attached(row) && !usable(input)) return;
    const snapshot = input && read(input, row.header);
    setPending(true);
    try {
      const reply = snapshot && input ? content(input, snapshot) : {};
      if (!choices.length && !reply.text && !reply.images) return;
      const sent = await store.answer(sessionID, row, { ...reply, ...(choices.length && { choices }) });
      if (sent && snapshot && input && draft.attached(row) && unchanged(input, snapshot)) {
        restore(input);
      }
    } catch (error) {
      warn(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
      context.renderer.requestRender();
    }
  };

  const skip = async (row: Row) => {
    if (pending()) return;
    setPending(true);
    try {
      if ((await store.dismiss(sessionID, row)) && draft.attached(row)) draft.detach();
    } finally {
      setPending(false);
      context.renderer.requestRender();
    }
  };

  context.keymap.layer(() => ({
    target: draft.editor,
    priority: 10,
    enabled: () => !!draft.editor() && (pending() || !!draft.owner() || !!draft.waiting().length),
    commands: ["input.submit", "prompt.submit", "prompt.queue"].map((id) => ({
      id,
      run: (_, event) => {
        if (draft.editor()?.traits.status === "SHELL") return false;
        event?.preventDefault();
        event?.stopPropagation();
        if (pending() || event?.repeated) return;
        const row = draft.active();
        if (row && draft.attached(row)) void send(row);
        else if (draft.waiting().length) warn("Reply to or skip the required questions first.");
        else warn("This question is no longer open. Clear the reply to return to chat.");
      },
    })),
  }));

  return { ...draft, send, skip, pending };
}

export type Replies = ReturnType<typeof replies>;
