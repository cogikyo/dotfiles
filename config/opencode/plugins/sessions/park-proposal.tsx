import { isEditBufferRenderable, type Renderable, type TextRenderable } from "@opentui/core";
import { Portal, useTerminalDimensions } from "@opentui/solid";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { leaves, Ledger, textual } from "../byline/ledger.ts";
import { activeForm } from "../question/native.ts";
import { colors } from "../statusline/palette.ts";
import { framed } from "../statusline/prompt.ts";
import { Ask, feedback, form } from "./decision.ts";
import { revise } from "./park-menu.tsx";
import { glyph, tone, type Park, type Wake } from "./park.ts";
import { eligible } from "./roles.ts";
import { message, type Context } from "./source.ts";
import { split, tag } from "./tags.ts";

const decode = Schema.decodeUnknownOption(Ask, { onExcessProperty: "error" });

function type(wake: Wake) {
  if (wake.kind === "qa") return wake.on === "desk" ? "Desk QA" : "Phone QA";
  if (wake.kind === "review") return "External review";
  return wake.kind[0].toUpperCase() + wake.kind.slice(1);
}

function peer(context: Context, id: string) {
  const data = context.data.session;
  const root = data.get(id);
  if (!root?.title || !eligible(root) || root.revert || id.startsWith("ses_aut_")) return;
  for (let current = root; ;) {
    if (tag(current.title)?.flags.includes("refusals")) return;
    if (!current.fork) break;
    const parent = data.get(current.fork.sessionID);
    if (!parent) return;
    current = parent;
  }
  const name = split(root.title).plain;
  if (!/[\p{Cc}\p{Zl}\p{Zp}]|\b(?:ses|aut|frm|msg)_/u.test(name)) return name;
}

function proposal(context: Context, sessionID: string) {
  const data = context.data.session;
  const first = activeForm(data.form, sessionID);
  if (first?.metadata?.kind !== "park" || first.metadata.version !== 2) return;
  const ask = Option.getOrUndefined(decode(data.get(sessionID)?.metadata?.parkAsk));
  if (!ask?.version || ask.form !== first.id || ask.park.by !== ask.by || ask.park.at !== ask.at) return;
  const { location, ...live } = first;
  try {
    const info = form(sessionID, ask);
    if (isDeepStrictEqual(live, info)) return { info, location, park: ask.park };
  } catch {
    return;
  }
}

function find(node: Renderable, matches: (child: Renderable) => boolean, depth: number): Renderable | undefined {
  if (matches(node)) return node;
  if (!depth) return;
  for (const child of node.getChildren()) {
    const match = find(child, matches, depth - 1);
    if (match) return match;
  }
}

const contains = (value: string) => (node: Renderable) =>
  textual(node) && leaves(node.textNode).some(([, , text]) => text === value);

function editor(anchor: Renderable) {
  for (const frame of anchor.parent?.getChildren() ?? []) {
    if (!framed(frame)) continue;
    const input = find(frame, isEditBufferRenderable, 8);
    if (isEditBufferRenderable(input) && input.traits.status === "ANSWER") return input;
  }
}

function attach(anchor: Renderable, context: Context, description: string, show: (box?: Renderable) => void) {
  const ledger = new Ledger();
  let mounted: Renderable | undefined;
  anchor.onLifecyclePass = () => {
    if (mounted) {
      if (!mounted.isDestroyed) return;
      mounted = undefined;
      ledger.clear();
      show();
    }
    if (context.keymap.mode.current() !== "form") return;
    for (const frame of anchor.parent?.getChildren() ?? []) {
      if (!framed(frame)) continue;
      const body = find(frame, contains(description), 4);
      const title = find(frame, contains("Park"), 3);
      if (!title?.parent || !body?.parent) continue;
      ledger.hide(title.parent);
      ledger.hide(body);
      mounted = body.parent;
      show(mounted);
      break;
    }
  };
  context.renderer.registerLifecyclePass(anchor);
  onCleanup(() => {
    anchor.onLifecyclePass = null;
    context.renderer.unregisterLifecyclePass(anchor);
    ledger.clear();
  });
}

export function Proposal(props: { context: Context; sessionID: string }) {
  const id = createMemo(() => {
    const first = activeForm(props.context.data.session.form, props.sessionID);
    return first?.metadata?.kind === "park" && first.metadata.version === 2 ? first.id : undefined;
  });
  return (
    <Show when={id()} keyed>
      {(formID) => panel(props.context, props.sessionID, formID)}
    </Show>
  );
}

function panel(context: Context, sessionID: string, formID: string) {
  let anchor: Renderable;
  const current = createMemo(() => proposal(context, sessionID), undefined, { equals: isDeepStrictEqual });
  context.keymap.layer(() => ({
    mode: "form",
    priority: 2,
    commands: ["return", "tab", "shift+tab"].map((bind) => ({
      bind,
      run: (): false | void => {
        const input = editor(anchor);
        if (!input) return false;
        const issue = feedback(formID, input.plainText);
        if (!issue) return false;
        context.ui.toast.show({ message: issue, variant: "warning" });
      },
    })),
  }));
  return (
    <>
      <box position="absolute" ref={(node) => (anchor = node)} />
      <Show when={current()} keyed>
        {(offer) => review(context, offer, anchor)}
      </Show>
    </>
  );
}

function terms(context: Context, { wake, next }: Park, description: string) {
  const trigger = description.split("\n")[1];
  const timed = wake.kind === "time" || wake.kind === "soak";
  const name = wake.kind === "soak" ? trigger : type(wake);
  if (wake.kind === "blocked") void context.data.session.sync(wake.on).catch(() => undefined);
  const qualifier = createMemo(() =>
    wake.kind === "time" ? trigger : wake.kind === "blocked" && peer(context, wake.on),
  );
  const details = () => {
    if (timed) return `Next: ${next}`;
    const condition =
      wake.kind === "blocked" && qualifier() ? `When ${qualifier()} confirms: ${wake.condition}` : trigger;
    return `${condition}\nNext: ${next}`;
  };
  return { timed, name, qualifier, details };
}

function review(
  context: Context,
  { info, park, location }: NonNullable<ReturnType<typeof proposal>>,
  anchor: Renderable,
) {
  const data = context.data.session;
  const { wake } = park;
  const description = info.fields[0].description;
  const { timed, name, qualifier, details } = terms(context, park, description);
  const [mount, show] = createSignal<Renderable>();
  attach(anchor, context, description, show);
  const [expanded, expand] = createSignal(false);
  const [overflow, hint] = createSignal(false);
  const dimensions = useTerminalDimensions();
  let scroll: TextRenderable | undefined;
  const page = (direction: number) => {
    if (scroll && !scroll.isDestroyed) scroll.scrollY += direction * Math.max(1, scroll.height - 1);
  };
  const active = () => mount() && !mount()?.isDestroyed && context.keymap.mode.current() === "form" && !editor(anchor);
  const change = async () => {
    if (!active()) return;
    try {
      const value = await revise(context, info.id, wake);
      if (!value || !active() || activeForm(data.form, info.sessionID)?.id !== info.id) return;
      await data.form.reply({ sessionID: info.sessionID, formID: info.id, answer: { q0: value } }, location);
    } catch (error) {
      context.ui.toast.show({ title: "Couldn’t request changes", message: message(error), variant: "error" });
    }
  };
  const toggle = () => {
    if (active()) expand((v) => !v);
  };
  context.keymap.layer(() => ({
    mode: "form",
    enabled: () => !!active(),
    commands: [
      { bind: "c", run: change },
      { bind: "d", run: toggle },
      { bind: "pageup", enabled: () => expanded() && overflow(), run: () => page(-1) },
      { bind: "pagedown", enabled: () => expanded() && overflow(), run: () => page(1) },
    ],
  }));
  return (
    <Show when={mount()} keyed>
      {(box) => (
        <Portal mount={box}>
          <text fg={colors[tone[wake.kind]]} wrapMode={timed ? "word" : "none"} truncate={!timed}>
            <b>{`${glyph(wake)} ${name}`}</b>
            {qualifier() ? ` · ${qualifier()}` : ""}
          </text>
          <text fg={context.theme.text.base}>{park.why}</text>
          <box flexDirection="row" gap={2} flexWrap="wrap">
            <text fg={context.theme.text.muted}>{park.resume ? "Auto-resume" : "Ask before starting"}</text>
            <text onMouseUp={toggle} fg={context.theme.text.base}>
              d <span style={{ fg: context.theme.text.muted }}>{expanded() ? "Details ▴" : "Details ▾"}</span>
            </text>
            <text onMouseUp={() => void change()} fg={context.theme.text.base}>
              c <span style={{ fg: context.theme.text.muted }}>Change…</span>
            </text>
            <Show when={expanded() && overflow()}>
              <text fg={context.theme.text.muted}>PgUp/PgDn</text>
            </Show>
          </box>
          <Show when={expanded()}>
            <box onSizeChange={() => hint(!!scroll?.maxScrollY)}>
              <text
                ref={(node) => (scroll = node)}
                maxHeight={Math.max(3, dimensions().height - 18)}
                fg={context.theme.text.base}
              >
                {details()}
              </text>
            </box>
          </Show>
        </Portal>
      )}
    </Show>
  );
}
