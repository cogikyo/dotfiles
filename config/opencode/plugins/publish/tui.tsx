import { Plugin } from "@opencode/plugin/tui";
import { CliRenderEvents, isEditBufferRenderable, type Renderable, type TextRenderable } from "@opentui/core";
import { Portal } from "@opentui/solid";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { leaves, Ledger, owned } from "../byline/ledger.ts";
import { activeForm } from "../question/native.ts";
import { framed } from "../statusline/prompt.ts";
import { deployBrief, headers, pushBrief, type DeployBrief, type Kind, type PushBrief } from "./offer.ts";
import { openQueue } from "./queue.tsx";

type Context = Plugin.Context;
type Review = DeployBrief | PushBrief;
type Window = { first: number; last: number; total: number };
type Field = { key: string; title: string; description: string; brief?: Review };
type Active = { id: string; brief: Review; extra: string; descBox: Renderable; frame: Renderable };

const REACH = 8;
const PADDING = 1;
const LEAST = 3;
const titles = new Set<string>(Object.values(headers));

const isText = (node: Renderable): node is TextRenderable => "plainText" in node && "scrollHeight" in node;
const isAnswer = (node: Renderable) => isEditBufferRenderable(node) && node.traits.status === "ANSWER";
const detailsText = (brief: Review) => [brief.details, brief.refs].filter(Boolean).join("\n\n");
const list = (heading: string, items: string[]) =>
  `${heading}:${items.length > 0 ? items.map((item) => `\n- ${item}`).join("") : " none known"}`;
const layout = (brief: Review) =>
  "name" in brief
    ? {
        kind: brief.kind,
        title: brief.name,
        lead: `${brief.lead}\n`,
        body: `\n\n${list("Steps", brief.steps)}\n\n${list("Risks", brief.risks)}`,
      }
    : { kind: undefined, title: brief.lead, lead: "", body: brief.note && `\n${brief.note}` };
const tones: Record<Kind, string> = { Ship: "cyan", Rocket: "orange", Package: "yellow" };
const tone = ({ hue, text }: Context["theme"], kind: Kind) => {
  const hues: Partial<Record<string, typeof hue.accent>> = hue;
  return hues[tones[kind]]?.[400] ?? text.base;
};
const readText = (node: TextRenderable) => {
  const parts = leaves(node.textNode);
  return parts.length > 0 ? parts.map(([, , text]) => text).join("") : node.plainText;
};

function find(
  node: Renderable | undefined,
  match: (child: Renderable) => boolean,
  depth: number,
): Renderable | undefined {
  if (!node || owned.has(node)) return;
  if (match(node)) return node;
  if (depth === 0) return;
  for (const child of node.getChildren()) {
    const found = find(child, match, depth - 1);
    if (found) return found;
  }
}

function publishInfo(context: Context, sessionID: string) {
  const form = activeForm(context.data.session.form, sessionID);
  if (form?.metadata?.kind !== "publish") return;
  const fields = form.fields.flatMap((field): Field[] => {
    if (field.type !== "string" || !field.description) return [];
    const cut = field.description.indexOf("\n\n");
    const target = cut < 0 ? field.description : field.description.slice(0, cut);
    const body = cut < 0 ? "" : field.description.slice(cut + 2);
    const brief =
      field.title === headers.deploy
        ? deployBrief(target, body)
        : field.title === headers.push
          ? pushBrief(target, body)
          : undefined;
    return [{ key: field.key, title: field.title ?? "", description: field.description, brief }];
  });
  return { id: form.id, title: form.title, fields };
}

function publishFrame(anchor: Renderable, title: string) {
  for (const container of [anchor.parent, anchor.parent?.parent]) {
    for (const frame of container?.getChildren() ?? []) {
      if (!framed(frame) || !frame.visible) continue;
      const inner = frame.getChildren().find((child) => child.visible && !owned.has(child));
      const titleBox = inner?.getChildren().find((child) => {
        if (owned.has(child)) return false;
        const heading = find(child, isText, 1);
        return heading && isText(heading) && readText(heading) === title;
      });
      if (container && inner && titleBox) return { container, frame, inner, titleBox };
    }
  }
}

function locate(anchor: Renderable, info: NonNullable<ReturnType<typeof publishInfo>>) {
  const host = publishFrame(anchor, info.title);
  if (!host) return;
  for (const child of host.inner.getChildren()) {
    if (!child.visible || child === host.titleBox || owned.has(child)) continue;
    const [descBox, optionsBox] = child.getChildren().filter((node) => node.visible && !owned.has(node));
    const text = descBox && optionsBox ? find(descBox, isText, 1) : undefined;
    if (!text || !isText(text)) continue;
    const raw = readText(text);
    const second = optionsBox.getChildren().filter((node) => node.visible && !owned.has(node))[1];
    const labelNode = find(second, (n) => isText(n) && titles.has(readText(n)), 3);
    const label = labelNode && isText(labelNode) ? readText(labelNode) : undefined;
    const field = info.fields.find((item) => item.description === raw && (!label || item.title === label));
    if (!field) continue;
    return { ...host, descBox, text, field, brief: label === field.title ? field.brief : undefined };
  }
}

type Located = NonNullable<ReturnType<typeof locate>>;
type State = {
  ledger: Ledger;
  anchor?: Renderable;
  briefText?: TextRenderable;
  fixed?: TextRenderable;
  content: string;
  end: boolean;
  padded?: { node: Renderable; rows: number };
  active: () => Active | undefined;
  setActive: (next: Active | undefined) => void;
  setExpanded: (next: boolean) => void;
  shown: () => Window | undefined;
  setShown: (next: Window | undefined) => void;
};

function releaseScroll(s: State) {
  if (s.fixed && !s.fixed.isDestroyed) {
    s.fixed.height = "auto";
    s.fixed.scrollY = 0;
  }
  s.fixed = undefined;
  s.content = "";
  s.end = false;
  s.setShown(undefined);
}

function unpad(s: State) {
  if (s.padded && !s.padded.node.isDestroyed) s.ledger.restore(s.padded.node);
  s.padded = undefined;
}

function clearAll(s: State) {
  releaseScroll(s);
  unpad(s);
  s.ledger.clear();
  s.briefText = undefined;
  s.setExpanded(false);
  s.setActive(undefined);
}

function reclaimPad(inner: Renderable, ledger: Ledger) {
  const visible = inner.getChildren().filter((child) => child.visible);
  const top = visible.length > 0 ? Math.max(0, visible[0].y - inner.y) : 0;
  const last = visible[visible.length - 1];
  const bottom = last ? Math.max(0, inner.y + inner.height - (last.y + last.height)) : 0;
  if (top + bottom === 0) return 0;
  inner.paddingTop = 0;
  inner.paddingBottom = 0;
  ledger.record(inner, "pad", () => {
    inner.paddingTop = top;
    inner.paddingBottom = bottom;
  });
  return top + bottom;
}

function paneSpace(container: Renderable, occupied: number, barExtra: number) {
  const pane = container.parent;
  if (!pane) return Infinity;
  const siblings = pane.getChildren().filter((node) => node.visible);
  const above = siblings[siblings.indexOf(container) - 1]?.height ?? 0;
  return pane.height - PADDING - above - (container.height - occupied - barExtra);
}

function roomFor(s: State, host: Located, text: TextRenderable, details: boolean) {
  const space = paneSpace(host.container, text.height, !details && s.shown() ? 1 : 0);
  const reclaimed = host.brief && s.padded?.node === host.inner ? s.padded.rows : 0;
  const normal = space - reclaimed;
  if (!host.brief || text.scrollHeight <= normal) {
    if (reclaimed > 0) unpad(s);
    return normal;
  }
  if (s.padded?.node !== host.inner) {
    unpad(s);
    const rows = reclaimPad(host.inner, s.ledger);
    if (rows > 0) s.padded = { node: host.inner, rows };
  }
  return normal + (s.padded?.node === host.inner ? s.padded.rows : 0);
}

function syncHost(s: State, info: ReturnType<typeof publishInfo>) {
  const host = info && s.anchor && !s.anchor.isDestroyed ? locate(s.anchor, info) : undefined;
  if (!info || !host) return clearAll(s);
  if (!host.brief) {
    if (s.active()) clearAll(s);
    return host;
  }
  const id = `${info.id}:${host.field.key}`;
  const prev = s.active();
  if (!prev || prev.id !== id || prev.descBox !== host.descBox || prev.frame !== host.frame) {
    clearAll(s);
    s.setActive({ id, brief: host.brief, extra: detailsText(host.brief), descBox: host.descBox, frame: host.frame });
  }
  s.ledger.hide(host.titleBox);
  s.ledger.hide(host.text);
  return host;
}

function fitHost(s: State, info: ReturnType<typeof publishInfo>) {
  const host = syncHost(s, info);
  if (!host) return;
  const text = host.brief ? s.briefText : host.text;
  if (!text || text.isDestroyed) return;
  const raw = host.brief ? "" : readText(text);
  if (text !== s.fixed || (!host.brief && raw !== s.content)) releaseScroll(s);
  const total = text.scrollHeight;
  const details = !!s.active()?.extra;
  const avail = roomFor(s, host, text, details);
  if (total <= avail) return releaseScroll(s);
  const height = Math.max(LEAST, avail - (details ? 0 : 1));
  if (text.height !== height) text.height = height;
  const max = Math.max(0, total - height);
  text.scrollY = s.end ? max : Math.min(text.scrollY, max);
  s.fixed = text;
  s.content = raw;
  s.setShown({ first: text.scrollY + 1, last: Math.min(total, text.scrollY + height), total });
}

function pageText(s: State, direction: 1 | -1) {
  if (!s.fixed || s.fixed.isDestroyed) return false;
  s.fixed.scrollY = Math.min(
    s.fixed.maxScrollY,
    Math.max(0, s.fixed.scrollY + direction * Math.max(1, s.fixed.height - 1)),
  );
  s.end = s.fixed.scrollY >= s.fixed.maxScrollY;
  return true;
}

function Brief(props: { context: Context; active: Active; expanded: boolean; onRef: (node: TextRenderable) => void }) {
  const view = () => layout(props.active.brief);
  const kind = () => view().kind;
  return (
    <Portal ref={(node) => void owned.add(node)} mount={props.active.descBox}>
      <text
        ref={(node: TextRenderable) => {
          owned.add(node);
          props.onRef(node);
        }}
        fg={props.context.theme.text.base}
      >
        <b>
          <Show when={kind()}>
            {(item) => <span style={{ fg: tone(props.context.theme, item()) }}>{`${item()}: `}</span>}
          </Show>
          {view().title}
        </b>
        {`\n${view().lead}`}
        <span style={{ fg: props.context.theme.text.muted }}>{props.active.brief.target}</span>
        {view().body}
        <span style={{ fg: props.context.theme.text.muted }}>
          {props.expanded && props.active.extra ? `\n\n${props.active.extra}` : ""}
        </span>
      </text>
    </Portal>
  );
}

function bindHost(renderer: Context["renderer"], s: State, info: () => ReturnType<typeof publishInfo>) {
  const onSync = () => syncHost(s, info());
  const onFit = () => fitHost(s, info());
  const node = s.anchor;
  if (node && !node.isDestroyed) {
    node.onLifecyclePass = onSync;
    renderer.registerLifecyclePass(node);
  }
  renderer.on(CliRenderEvents.FRAME, onFit);
  onCleanup(() => {
    if (node && !node.isDestroyed) {
      node.onLifecyclePass = null;
      renderer.unregisterLifecyclePass(node);
    }
    renderer.off(CliRenderEvents.FRAME, onFit);
    clearAll(s);
  });
  return onFit;
}

function Draft(props: { context: Context; sessionID: string }) {
  const info = createMemo(() => publishInfo(props.context, props.sessionID));
  const hasForm = createMemo(() => !!info());
  const [active, setActive] = createSignal<Active | undefined>();
  const [expanded, setExpanded] = createSignal(false);
  const [shown, setShown] = createSignal<Window | undefined>(undefined, {
    equals: (a, b) => a?.first === b?.first && a?.last === b?.last && a?.total === b?.total,
  });
  const state: State = {
    ledger: new Ledger(),
    content: "",
    end: false,
    active,
    setActive,
    setExpanded,
    shown,
    setShown,
  };
  const hasDetails = () => !!active()?.extra;

  const canToggle = () => {
    const cur = active();
    return (
      !!cur?.extra &&
      !cur.frame.isDestroyed &&
      props.context.keymap.mode.current() === "form" &&
      !find(cur.frame, isAnswer, REACH)
    );
  };
  const toggle = () => {
    if (!hasDetails()) return;
    const next = !expanded();
    state.end = false;
    if (!next && state.fixed && !state.fixed.isDestroyed) state.fixed.scrollY = 0;
    setExpanded(next);
  };

  createEffect(() => {
    if (!hasForm()) return;
    const onFit = bindHost(props.context.renderer, state, info);
    props.context.keymap.layer(() => ({
      mode: "form",
      enabled: () => !!shown() || canToggle(),
      commands: [
        { bind: "d", enabled: canToggle, run: toggle },
        { bind: "pageup", enabled: () => !!shown(), run: () => pageText(state, -1) && onFit() },
        { bind: "pagedown", enabled: () => !!shown(), run: () => pageText(state, 1) && onFit() },
      ],
    }));
  });

  return (
    <box ref={(node: Renderable) => (state.anchor = node)} flexShrink={0}>
      <Show when={active()} keyed>
        {(cur) => (
          <Brief context={props.context} active={cur} expanded={expanded()} onRef={(n) => (state.briefText = n)} />
        )}
      </Show>
      <Show when={hasDetails() || shown()}>
        <box paddingLeft={3} flexDirection="row" gap={2}>
          <Show when={hasDetails()}>
            <text onMouseUp={toggle} fg={props.context.theme.text.base} wrapMode="none">
              d <span style={{ fg: props.context.theme.text.muted }}>{expanded() ? "Details ▴" : "Details ▾"}</span>
            </text>
          </Show>
          <Show when={shown()}>
            {(win) => (
              <text fg={props.context.theme.text.muted} wrapMode="none">
                {hasDetails()
                  ? `PgUp/PgDn ${win().first}–${win().last} of ${win().total}`
                  : `PgUp/PgDn scroll · lines ${win().first}–${win().last} of ${win().total}`}
              </text>
            )}
          </Show>
        </box>
      </Show>
    </box>
  );
}

export default Plugin.define({
  id: "publish",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "publish.queue",
          title: "Release Queue",
          description: "See Deploy reviews, blockers and recent outcomes across sessions",
          group: "Session",
          palette: true,
          run: () => openQueue(context),
        },
      ],
    }));
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => <Draft context={context} sessionID={input.sessionID} />,
    });
  },
});
