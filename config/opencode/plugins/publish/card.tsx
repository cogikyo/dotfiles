import type { Plugin } from "@opencode/plugin/tui";
import type { Renderable, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack } from "solid-js";
import { inline } from "../question/inline.ts";
import { chatEditor, restore } from "../question/quote.ts";
import { Action, bold, ink, Prose, Rail, secondary } from "../question/sidebar.tsx";
import { composer } from "./composer.ts";
import { digest, type Item, offered, send, unseen, yes } from "./item.ts";
import { buyBrief, cardOnly, deployBrief, headers, pushBrief } from "./offer.ts";
import { Exact } from "./exact.tsx";
import { api, type Shipped, type Stage } from "./rpc.ts";

type Context = Plugin.Context;
type Form = NonNullable<ReturnType<Context["data"]["session"]["form"]["list"]>>[number];

type Layer = ReturnType<Parameters<Context["keymap"]["layer"]>[0]>;
type Run = NonNullable<NonNullable<Layer["commands"]>[number]["run"]>;

const GUARD_MS = 500;
const publishing = (form: Form) => (form.metadata?.kind === "publish" ? offered(form) : undefined);

const list = (heading: string, items: readonly string[]) =>
  `${heading}:${items.length ? items.map((item) => `\n- ${item}`).join("") : " none known"}`;

function brief({ kind, target, body }: Item) {
  if (kind === "post") return { title: target, text: body, details: "" };
  if (kind === "buy") {
    const parsed = buyBrief(body);
    if (typeof parsed === "string") return { title: target, text: body, details: "" };
    const { name, lead, price, renews, pays, details } = parsed;
    const renewal = renews === "No" ? "Doesn't renew" : `Renews ${renews}`;
    return {
      title: `${name} · ${price}`,
      text: `${target} · ${renewal} · ${pays}`,
      prose: lead,
      details,
    };
  }
  const parsed = kind === "push" ? pushBrief(target, body) : deployBrief(target, body);
  if (!parsed) return { title: target, text: body, details: "" };
  const { name, lead, steps, risks, details, refs } = parsed;
  return {
    title: name,
    text: target,
    prose: `${lead}\n\n${list("Steps", steps)}\n\n${list("Risks", risks)}`,
    details: [details, refs].filter(Boolean).join("\n\n"),
  };
}

function Entry(props: { context: Context; item: Item; held: boolean; alone: boolean; open: boolean; run: () => void }) {
  const theme = () => props.context.theme;
  const view = createMemo(() => brief(props.item));
  const label = () => `${headers[props.item.kind]}: ${view().title}`;
  const title = createMemo(() => (view().prose && !unseen.test(label()) ? inline(label(), "literal") : undefined));
  const fg = () => (props.held ? theme().text.muted : ink(theme()));
  return (
    <box flexDirection="column" flexShrink={0}>
      <Show
        when={!props.alone}
        fallback={
          <text fg={ink(theme())} attributes={bold}>
            <Show when={title()} fallback={label()}>
              {(parts) => <Prose context={props.context} text={parts()} />}
            </Show>
          </text>
        }
      >
        <Action
          context={props.context}
          prefix={props.held ? "[ ] " : "[✓] "}
          label={title() ?? label()}
          primary={!props.held}
          run={props.run}
        />
      </Show>
      <Exact context={props.context} text={view().text} fg={fg()} />
      <Show when={view().prose}>
        {(text) => (
          <box marginTop={1}>
            <Show when={!unseen.test(text())} fallback={<Exact context={props.context} text={text()} fg={fg()} />}>
              <text fg={fg()}>
                <Prose context={props.context} text={inline(text(), "literal")} />
              </text>
            </Show>
          </box>
        )}
      </Show>
      <Show when={props.open && view().details}>
        <Exact context={props.context} text={`\n${view().details}`} fg={secondary(theme())} />
      </Show>
    </box>
  );
}

function answers(context: Context, form: Form, items: readonly Item[]) {
  const [busy, setBusy] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const { sessionID, id } = form;
  const mark = digest({ form: id, root: sessionID, items });
  const act = async (work: () => Promise<unknown>) => {
    if (busy()) return false;
    setBusy(true);
    try {
      await work();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      context.ui.toast.show({ variant: "error", title: "Publish", message });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const kept = async () => {
    for (; ; await Bun.sleep(50)) {
      const { state } = await context.client.rpc(api).taken({ sessionID, formID: id });
      if (state === "saved") return;
      if (state === "lost") throw new Error("Your answer didn't go through.");
    }
  };
  const reply = (answer: { decision: readonly string[]; changes?: string }) =>
    act(async () => {
      await context.data.session.form.reply({ sessionID, formID: id, answer }, form.location);
      await kept();
    });
  return {
    busy,
    editing,
    hold: () => reply({ decision: ["hold"] }),
    approve: (ids: readonly string[]) => reply({ decision: ids.map((id) => yes(mark, id)) }),
    changes: async () => {
      setEditing(true);
      try {
        let text = await context.ui.dialog.prompt({ title: "Request changes" });
        while (text?.trim() && !(await reply({ decision: ["hold"], changes: text })))
          text = await context.ui.dialog.prompt({ title: "Request changes", value: text });
      } finally {
        setEditing(false);
      }
    },
    say: (text: string) =>
      act(() => {
        const post = items[0].kind === "post" && { metadata: { post: { form: id, digest: mark } } };
        return context.client.session.prompt({ sessionID, text, ...post });
      }),
  };
}

function Offer(props: {
  context: Context;
  form: Form;
  items: readonly Item[];
  editor: () => TextareaRenderable | undefined;
}) {
  const { context, form, items, editor } = untrack(() => ({ ...props }));
  const theme = () => context.theme;
  const size = useTerminalDimensions();
  const reply = answers(context, form, items);
  const [held, setHeld] = createSignal<readonly string[]>([]);
  const [open, setOpen] = createSignal(false);
  const [seen, setSeen] = createSignal(false);
  const chat = composer(
    context.data.session,
    { form: form.id, root: form.sessionID, items },
    createMemo(() => seen() && !held().length && !reply.busy() && !reply.editing()),
  );
  onCleanup(() => chat?.dispose());
  let scroll: ScrollBoxRenderable | undefined;
  const timer = setTimeout(() => setSeen(true), GUARD_MS);
  onCleanup(() => clearTimeout(timer));

  const chosen = createMemo(() => items.map(({ id }) => id).filter((id) => !held().includes(id)));
  const toggle = (id: string) => {
    if (items.length > 1) setHeld((ids) => (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]));
  };
  const approve = () => {
    if (seen() && chosen().length) void reply.approve(chosen());
  };
  const detailed = items.some((item) => brief(item).details);
  const verb = () => {
    if (items.length > 1) return `Approve ${chosen().length} of ${items.length}`;
    return items[0].kind === "post" ? "Send" : headers[items[0].kind];
  };

  const submit =
    (queued: boolean): Run =>
    (_, event) => {
      const input = editor();
      if (!input || input.traits.status === "SHELL") return false;
      const text = input.plainText;
      const marked = input.extmarks.getAll().length > 0;
      const empty = !text.trim() && !marked;
      chat?.snapshot(queued || marked || event?.repeated ? undefined : text);
      if (!empty && (marked || !send(text))) return false;
      event?.preventDefault();
      event?.stopPropagation();
      if (event?.repeated || !seen()) return;
      if (empty) return void reply.hold();
      const only = items.length === 1 && items[0].kind === "post" ? undefined : items.find(cardOnly);
      const blocked = queued
        ? "Press Enter to send it now. A queued message approves nothing."
        : only
          ? `${only.id} is a ${cardOnly(only)}, so use the card.`
          : held().length && "That would approve every item, so use the card.";
      if (blocked) return context.ui.toast.show({ variant: "warning", message: blocked });
      void reply.say(text).then((sent) => {
        if (sent && !input.isDestroyed && input.plainText === text) restore(input);
      });
    };

  context.keymap.layer(() => ({
    target: editor,
    priority: 5,
    enabled: () => !!editor() && !reply.busy(),
    commands: [
      ...["input.submit", "prompt.submit"].map((id) => ({ id, run: submit(false) })),
      { id: "prompt.queue", run: submit(true) },
      { bind: "ctrl+y", title: "Approve Publish set", group: "Session", run: approve },
      ...items.map(({ id }, index) => ({ bind: `alt+${index + 1}`, run: () => toggle(id) })),
      { bind: "pageup", run: () => scroll?.scrollBy(-Math.max(1, scroll.height - 1)) },
      { bind: "pagedown", run: () => scroll?.scrollBy(Math.max(1, scroll.height - 1)) },
    ],
  }));

  return (
    <Rail borderColor={secondary(theme())} backgroundColor={theme().background.raised.base}>
      <box flexDirection="column" gap={1} paddingY={size().height >= 30 ? 1 : 0}>
        <scrollbox
          ref={(node: ScrollBoxRenderable) => (scroll = node)}
          maxHeight={Math.max(5, Math.floor((size().height - 10) * 0.6))}
          contentOptions={{ minHeight: 0 }}
          horizontalScrollbarOptions={{ visible: false }}
        >
          <box flexDirection="column" gap={1}>
            <For each={items}>
              {(item) => (
                <Entry
                  context={context}
                  item={item}
                  held={held().includes(item.id)}
                  alone={items.length === 1}
                  open={open()}
                  run={() => toggle(item.id)}
                />
              )}
            </For>
          </box>
        </scrollbox>
        <box flexDirection="row" flexWrap="wrap" columnGap={3}>
          <Action
            context={context}
            label={`${verb()} ctrl+y`}
            primary
            disabled={reply.busy() || !chosen().length}
            run={approve}
          />
          <Action context={context} label="Not now ↵" disabled={reply.busy()} run={() => void reply.hold()} />
          <Action context={context} label="Request changes" disabled={reply.busy()} run={() => void reply.changes()} />
          <Show when={detailed}>
            <Action
              context={context}
              label={open() ? "Details ▴" : "Details ▾"}
              quiet
              run={() => setOpen((value) => !value)}
            />
          </Show>
        </box>
      </box>
    </Rail>
  );
}

const marks: Record<Stage, string> = {
  held: "– held",
  waiting: "· approved",
  started: "◐ running",
  done: "✓ done",
  failed: "✗ failed",
  unknown: "? unknown",
  unreached: "· not reached",
};

function Running(props: { context: Context; sessionID: string }) {
  const { context, sessionID } = untrack(() => ({ ...props }));
  const rpc = context.client.rpc(api);
  const [ship, setShip] = createSignal<Shipped>();
  let ticket = 0;
  const load = async () => {
    const current = ++ticket;
    const result = await rpc.set({ sessionID }).catch(() => undefined);
    if (current === ticket) setShip(result?.set);
  };
  const offs = ([`rpc.${api.id}.changed`, "server.connected", "plugin.updated"] as const).map((event) =>
    context.data.on(event, () => void load()),
  );
  onCleanup(() => {
    ticket++;
    offs.forEach((off) => off());
  });
  void load();
  return (
    <Show when={!ship()?.ended && ship()}>
      {(live) => (
        <box paddingLeft={3} flexDirection="column" flexShrink={0}>
          <For each={live().rows}>
            {(row) => (
              <text fg={row.state === "failed" ? context.theme.text.feedback.error.base : context.theme.text.muted}>
                {`${marks[row.state]} · ${headers[row.kind]}: ${row.name}${row.reported ? " (reported)" : ""}`}
              </text>
            )}
          </For>
        </box>
      )}
    </Show>
  );
}

export function Publish(props: { context: Context; sessionID: string }) {
  const { context } = untrack(() => ({ ...props }));
  const [editor, setEditor] = createSignal<TextareaRenderable>();
  const form = createMemo(() => context.data.session.form.list(props.sessionID)?.find(publishing));
  const attach = (anchor: Renderable) => {
    anchor.onLifecyclePass = () => setEditor(chatEditor(anchor));
    context.renderer.registerLifecyclePass(anchor);
    onCleanup(() => {
      anchor.onLifecyclePass = null;
      context.renderer.unregisterLifecyclePass(anchor);
    });
  };
  createEffect(on(form, () => context.renderer.requestRender()));
  return (
    <box ref={attach} flexDirection="column" flexShrink={0}>
      <Running context={context} sessionID={props.sessionID} />
      <Show when={form()} keyed>
        {(shown) => <Offer context={context} form={shown} items={publishing(shown)!} editor={editor} />}
      </Show>
    </box>
  );
}
