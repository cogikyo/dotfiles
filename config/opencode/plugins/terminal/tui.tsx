import { Plugin } from "@opencode/plugin/tui";
import { CodeRenderable, type CliRenderer, type Renderable } from "@opentui/core";
import { Schema } from "effect";
import { createRoot, onCleanup } from "solid-js";
import { approver, command as quoted, Waiting } from "../approve/record.ts";
import { leaves, Ledger, owned, textual, type Text } from "../byline/ledger.ts";
import { load as language } from "../code-blocks/parsers.ts";
import { load, type Vagari } from "../code-blocks/vagari.ts";
import { activeForm } from "../question/native.ts";
import { framed } from "../statusline/prompt.ts";

type Context = Plugin.Context;
type Leaf = ReturnType<typeof leaves>[number];
type Shell = { renderer: CliRenderer; vagari: Vagari; filetype: string };

export default Plugin.define({
  id: "terminal",
  setup(context) {
    const vagari = load(context.renderer.nativeScene);
    const shell = { renderer: context.renderer, vagari, filetype: language("bash").filetype };
    const stop = resyncs(context.data);
    const unmount = createRoot((dispose) => {
      context.ui.slot({
        append: "session.composer.top",
        render: (input) => <Tint context={context} shell={shell} sessionID={input.sessionID} />,
      });
      return dispose;
    });
    return () => {
      for (const off of stop) off();
      unmount();
      return context.renderer.idle().then(() => vagari.destroy());
    };
  },
});

function resyncs(data: Context["data"]) {
  const resync = (sessionID: string, messageID: string, id: string) => {
    const stale = data.session.permission
      .list(sessionID)
      ?.some(
        (request) =>
          request.action === "terminal" &&
          request.source?.messageID === messageID &&
          request.source.id === id &&
          request.resources.every((resource) => resource === approver(resource.slice(-32))),
      );
    if (!stale) return;
    data.session.permission.invalidate(sessionID);
    void data.session.permission.sync(sessionID);
  };
  return [
    data.on("session.tool.progress", ({ data: event }) => {
      if (event.metadata.phase === "running") resync(event.sessionID, event.assistantMessageID, event.id);
    }),
    data.on("session.tool.success", ({ data: event }) => resync(event.sessionID, event.assistantMessageID, event.id)),
    data.on("session.tool.failed", ({ data: event }) => resync(event.sessionID, event.assistantMessageID, event.id)),
  ];
}

function Tint(props: { context: Context; shell: Shell; sessionID?: string }) {
  const attach = (anchor: Renderable) => {
    const { renderer } = props.context;
    const ledger = new Ledger();
    const run = () => {
      ledger.prune();
      const docked = locate(props.context, anchor, props.sessionID);
      if (!docked) return ledger.clear();
      const red = props.context.theme.text.feedback.error.base;
      const { frame, title, commands } = docked;
      ledger.paint(title, title, red);
      ledger.adjust(frame, "border", red, {
        get: () => frame.borderColor,
        set: (color) => (frame.borderColor = color),
      });
      highlight(ledger, frame, commands, props.shell);
    };
    anchor.onLifecyclePass = run;
    renderer.registerLifecyclePass(anchor);
    return () => {
      anchor.onLifecyclePass = null;
      renderer.unregisterLifecyclePass(anchor);
      ledger.clear();
    };
  };

  return <box position="absolute" ref={(box) => onCleanup(attach(box))} />;
}

function locate({ data }: Context, anchor: Renderable, sessionID?: string) {
  if (sessionID === undefined) return;
  const form = activeForm(data.session.form, sessionID);
  const commands = form && call(data, sessionID, form.metadata);
  if (!commands) return;
  for (const frame of anchor.parent?.getChildren() ?? []) {
    if (!framed(frame)) continue;
    const title = find(frame, (value) => value === form.title, 3);
    if (title) return { frame, title: title.text, commands };
  }
}

function call(data: Context["data"], sessionID: string, metadata: unknown) {
  if (!record(metadata) || !record(metadata.tool)) return;
  const part = tool(data, sessionID, metadata.tool);
  if (metadata.kind === "question" && part?.name === "terminal") {
    const command = record(part.state.input) ? part.state.input.command : undefined;
    return typeof command === "string" ? [command] : undefined;
  }
  if (metadata.kind !== "approve" || part?.name !== "approve" || part.state.status !== "running") return;
  const waiting = part.state.metadata;
  if (!Schema.is(Waiting)(waiting) || waiting.id !== metadata.turnkeyID) return;
  return [approver(waiting.id), quoted(waiting.argv)];
}

function tool(data: Context["data"], sessionID: string, { messageID, id }: Record<string, unknown>) {
  if (typeof messageID !== "string") return;
  const message = data.session.message.get(sessionID, messageID);
  if (message?.type !== "assistant") return;
  const part = message.content.find((item) => item.type === "tool" && item.id === id);
  return part?.type === "tool" ? part : undefined;
}

function highlight(ledger: Ledger, frame: Renderable, commands: readonly string[], shell: Shell) {
  // This match depends on ask() in server.ts and approve/prompt.ts placing the command last, after a blank line.
  for (const command of commands) {
    const body = find(frame, (value) => value.endsWith(`\n\n${command}`), 4);
    const box = body?.text.parent;
    if (!body || !box) continue;
    const mounted = box.getChildren().find((child) => owned.has(child));
    if (mounted instanceof CodeRenderable && mounted.content !== command) return;
    const [node, index, value] = body.leaf;
    ledger.write(body.text, node, index, value.slice(0, -command.length).trimEnd());
    if (mounted) return;
    const code = new CodeRenderable(shell.renderer, {
      content: command,
      filetype: shell.filetype,
      syntaxStyle: shell.vagari.style("bash"),
      fg: shell.vagari.fg,
      drawUnstyledText: true,
      wrapMode: "word",
      marginTop: 1,
      marginLeft: 2,
      flexShrink: 0,
    });
    owned.add(code);
    ledger.mount(box, code, box.getChildren().indexOf(body.text) + 1);
    return;
  }
}

function find(
  node: Renderable,
  match: (value: string) => boolean,
  depth: number,
): { text: Text; leaf: Leaf } | undefined {
  for (const child of node.getChildren()) {
    if (owned.has(child)) continue;
    if (textual(child)) {
      const leaf = leaves(child.textNode).find(([, , value]) => match(value));
      if (leaf) return { text: child, leaf };
    } else if (depth > 1) {
      const found = find(child, match, depth - 1);
      if (found) return found;
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
