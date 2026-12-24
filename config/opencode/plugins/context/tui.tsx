import { Plugin } from "@opencode/plugin/tui";
import { type BoxRenderable, type Renderable, RGBA, ScrollBoxRenderable } from "@opentui/core";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { api as collab } from "../collab/rpc.ts";
import { file as ruleFile, sentRole } from "../collab/rules.ts";
import { cyan, edit, fail, glyph as shortcuts, hover, Section } from "./section.tsx";
import {
  configRoot,
  identity,
  instructions,
  isBuiltin,
  isConfigAgents,
  isGlobal,
  isMarkdown,
  isSubagent,
  isTemporary,
  kindOf,
  label,
  preview,
} from "./source.ts";
import { openBreakdown } from "./view.tsx";

type Context = Plugin.Context;
type Session = NonNullable<ReturnType<Context["data"]["session"]["get"]>>;
type Message = ReturnType<Context["data"]["session"]["message"]["list"]>[number];
type Skill = NonNullable<ReturnType<Context["data"]["location"]["skill"]["list"]>>[number];
type Prompts = Record<string, string[]>;
type Load = { path: string; time: number; builtin?: Skill };

type Item = {
  path: string;
  label: string;
  icon: string;
  color: RGBA;
  time: number;
  compacted: boolean;
  skill: boolean;
  builtin?: Skill;
};

const snapshots = "/tmp/opencode/skills";
const heading = 1;
const settle = 300;

const Config = Schema.Struct({
  agents: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ system: Schema.optional(Schema.Unknown) }))),
});

const colors = {
  blue: RGBA.fromHex("#7492ef"),
  green: RGBA.fromHex("#95cb79"),
  yellow: RGBA.fromHex("#f5c069"),
  orange: RGBA.fromHex("#f8b486"),
  red: RGBA.fromHex("#f08898"),
  magenta: RGBA.fromHex("#b29ae8"),
  pink: RGBA.fromHex("#ea76c0"),
  cyan,
  sky: RGBA.fromHex("#7cc5ef"),
  muted: RGBA.fromHex("#7b7fb0"),
} as const;

const glyph = {
  ...shortcuts,
  agents: "\u{f0bc9}",
  subagent: "\u{e36e}",
  folder: "\u{ea83}",
  skill: "\u{f0e7}",
  skillProject: "\u{f03d7}",
  command: "\u{f0633}",
  commandProject: "\u{f085b}",
  partial: "\u{f0219}",
  markdown: "\u{f0354}",
  compacted: "\u{ef2d}",
  readme: "\u{ef0d}",
};

const models = new Map([
  ["astra", { label: "Astra", icon: "\u{f51f}", color: colors.yellow }],
  ["neon", { label: "Neon", icon: "\u{f331}", color: colors.cyan }],
  ["opus", { label: "Opus", icon: "\u{f001}", color: colors.magenta }],
]);

export default Plugin.define({
  id: "context",
  setup(context) {
    const prompts = agentPrompts();
    context.ui.slot({
      after: "sidebar.content",
      render: (input) => <Sidebar context={context} sessionID={input.sessionID} prompts={prompts} />,
    });
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{ id: "context.breakdown", title: "Context breakdown", run: () => openBreakdown(context) }],
    }));
  },
});

function Sidebar(props: { context: Context; sessionID: string; prompts: Prompts }) {
  const session = () => props.context.data.session.get(props.sessionID);
  createEffect(() => {
    const location = session()?.location;
    if (!location) return;
    const { skill, agent } = props.context.data.location;
    if (!skill.list(location)) void skill.sync(location);
    if (!agent.list(location)) void agent.sync(location);
  });
  const sent = sentFiles(props);
  const pins = createMemo(() => {
    const current = session();
    return current && instructions(props.context, current);
  });
  const list = createMemo(() => {
    const current = session();
    const files = pins();
    return current && files ? items(props, current, files, sent()) : [];
  });

  const [box, setBox] = createSignal<BoxRenderable>();
  const [layout, relayout] = createSignal(undefined, { equals: false });
  createEffect(() => {
    const node = box();
    const content = node?.parent;
    const scroll = node && scrollbox(node);
    if (!content || !scroll) return;
    content.on("resize", relayout);
    scroll.viewport.on("resize", relayout);
    scroll.afterLayout(relayout);
    onCleanup(() => {
      content.off("resize", relayout);
      scroll.viewport.off("resize", relayout);
    });
  });
  const fits = createMemo((shown: boolean) => {
    layout();
    const node = box();
    const content = node?.parent;
    const scroll = node && scrollbox(node);
    if (!content || !scroll) return false;
    // In OpenTUI 0.8.4, the parent resize hook sees the new content.height while node.height is a round behind.
    // Using node.height here can flip the section open and closed until the 8-round LayoutLimit aborts the frame.
    const own = shown ? heading + list().length : heading;
    return content.height - own + heading + list().length <= scroll.viewport.height;
  }, false);

  return (
    <Show when={list().length > 0}>
      <box ref={setBox}>
        <Section
          context={props.context}
          title="Markdown Context"
          detail={`${list().length} read`}
          open={fits()}
          collapsedIcon={sent()?.map(sentRole).find(Boolean)?.icon}
        >
          <For each={list()}>{(entry) => <Row context={props.context} entry={entry} />}</For>
        </Section>
      </box>
    </Show>
  );
}

function sentFiles(props: { context: Context; sessionID: string }) {
  const rpc = () => props.context.client.rpc(collab);
  const [pulse, setPulse] = createSignal(0);
  createEffect(() => {
    const id = props.sessionID;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = rpc().events.on("changed", (event) => {
      if (event.data.sessionID !== id) return;
      clearTimeout(timer);
      timer = setTimeout(() => setPulse((count) => count + 1), settle);
    });
    onCleanup(() => {
      off();
      clearTimeout(timer);
    });
  });
  const [files] = createResource(
    () => ({
      sessionID: props.sessionID,
      directory: props.context.data.session.get(props.sessionID)?.location.directory,
      pulse: pulse(),
    }),
    ({ sessionID: id, directory: dir }) =>
      rpc()
        .state({ sessionID: id }, dir ? { location: { directory: dir } } : undefined)
        .then((state) => ({ sessionID: id, files: state.files }))
        .catch(() => undefined),
  );
  return () => (files.latest?.sessionID === props.sessionID ? files.latest.files : undefined);
}

function scrollbox(node: Renderable) {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (parent instanceof ScrollBoxRenderable) return parent;
}

function Row(props: { context: Context; entry: Item }) {
  const [hovered, setHovered] = createSignal(false);

  return (
    <box
      flexDirection="row"
      onMouseDown={() => open(props.context, props.entry)}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
    >
      <text fg={hovered() ? hover : props.entry.color} wrapMode="none" flexShrink={0}>
        {`${hovered() ? glyph.nvim : props.entry.icon} `}
      </text>
      <text fg={hovered() ? hover : props.context.theme.text.muted} wrapMode="none" flexShrink={1}>
        {props.entry.label.replace(/\s*\n\s*/g, " ")}
      </text>
    </box>
  );
}

function ruleItem(entry: string, sent: boolean): Item | undefined {
  const file = ruleFile(entry);
  if (!file) return;
  const stem = path.basename(file, ".md");
  const model = models.get(stem.toLowerCase());
  const display = sentRole(entry) ?? model;
  return {
    path: file,
    label: display?.label ?? stem,
    icon: display?.icon ?? glyph.collab,
    color: sent ? (model?.color ?? colors.cyan) : colors.muted,
    time: 0,
    compacted: false,
    skill: false,
  };
}

function items(
  props: { context: Context; prompts: Prompts },
  session: Session,
  pins: ReturnType<typeof instructions>,
  sent: readonly string[] | undefined,
) {
  const context = props.context;
  const roots = [
    ...new Set([session.location.directory, context.data.project.get(session.projectID)?.canonical]),
  ].filter((root): root is string => !!root);
  const { agent, agents } = pins;
  const footer = new Set(Object.values(pins.links).flatMap((file) => (file ? [identity(file)] : [])));
  const pinned = new Map<string, Item>();
  const visible = (file: string) => {
    const key = identity(file);
    return isTemporary(file, key) || footer.has(key) || pinned.has(key) ? undefined : key;
  };
  const messages = context.data.session.message.list(session.id);
  const rules = sent ?? preview(session, agents, messages).map((rule) => rule.label);
  for (const entry of rules) {
    const row = ruleItem(entry, !!sent);
    if (row) pinned.set(identity(row.path), row);
  }
  if (agent) {
    for (const file of props.prompts[agent] ?? [path.join(configRoot, "agents", `${agent}.md`)]) {
      const key = visible(file);
      if (key && existsSync(file)) pinned.set(key, item(roots, { path: file, time: 0 }, false));
    }
  }

  const skills = context.data.location.skill.list(session.location);
  const skill = (id: string) => skills?.find((entry) => entry.id === id);
  const reads = new Map<string, Item>();
  for (const file of pins.nested) {
    const key = visible(file);
    if (key) reads.set(key, item(roots, { path: file, time: 0 }, false));
  }
  const boundary = messages.findLastIndex((message) => message.type === "compaction" && message.status === "completed");
  messages.forEach((message, index) => {
    for (const load of loads(message, session.location.directory, skill)) {
      const key = visible(load.path);
      if (!key) continue;
      const compacted = index < boundary;
      const existing = reads.get(key);
      if (!existing) {
        reads.set(key, item(roots, load, compacted));
        continue;
      }
      if (load.time >= existing.time) reads.set(key, item(roots, load, existing.compacted && compacted));
      else existing.compacted &&= compacted;
    }
  });

  const ordered = [...reads.values()].toSorted(
    (left, right) => Number(right.skill) - Number(left.skill) || right.time - left.time,
  );
  return [...pinned.values(), ...ordered];
}

function loads(message: Message, directory: string, skill: (id: string) => Skill | undefined): Load[] {
  if (message.type === "skill") {
    const entry = skill(message.skill);
    return entry ? [skillLoad(entry, message.time.created)] : [];
  }
  if (message.type === "synthetic") {
    const instruction = message.metadata?.instruction;
    const paths = instruction && typeof instruction === "object" && "paths" in instruction ? instruction.paths : [];
    return Array.isArray(paths)
      ? paths.filter((file) => typeof file === "string").map((file) => ({ path: file, time: message.time.created }))
      : [];
  }
  if (message.type !== "assistant") return [];
  return message.content.flatMap((part): Load[] => {
    if (part.type !== "tool" || part.state.status !== "completed") return [];
    const time = part.time.completed ?? message.time.created;
    const input = part.state.input;
    if (part.name === "read" && typeof input.path === "string") return read(input.path, directory, time, skill);
    if (part.name !== "skill" || typeof input.id !== "string") return [];
    const entry = skill(input.id);
    if (entry) return [skillLoad(entry, time)];
    const dir = part.state.metadata?.directory;
    if (typeof dir !== "string" || isBuiltin(dir)) return [];
    const file = path.join(dir, "SKILL.md");
    return isBuiltin(file) ? [] : [{ path: file, time }];
  });
}

function read(file: string, directory: string, time: number, skill: (id: string) => Skill | undefined): Load[] {
  if (!file.startsWith("skill://"))
    return isMarkdown(file) ? [{ path: path.resolve(directory, expand(file)), time }] : [];
  const [id, ...rest] = file.slice("skill://".length).replace(/\/+$/, "").split("/");
  const entry = rest.join("/") === "SKILL.md" ? skill(id) : undefined;
  return entry?.path.startsWith("skill://") ? [skillLoad(entry, time)] : [];
}

function skillLoad(entry: Skill, time: number): Load {
  return isBuiltin(entry.path) ? { path: entry.path, time, builtin: entry } : { path: entry.path, time };
}

function item(roots: readonly string[], load: Load, compacted: boolean): Item {
  const { path: file, time, builtin } = load;
  const kind = kindOf(file);
  return {
    path: file,
    label: builtin?.name ?? label(roots, file, kind),
    skill: !!builtin || kind === "skill",
    time,
    compacted,
    builtin,
    ...(compacted ? { icon: glyph.compacted, color: colors.red } : appearance(file, kind)),
  };
}

function appearance(file: string, kind: ReturnType<typeof kindOf>) {
  switch (kind) {
    case "readme":
      return { icon: glyph.readme, color: colors.green };
    case "agents":
      if (isConfigAgents(file)) return { icon: coreIcon(file), color: colors.cyan };
      return { icon: glyph.folder, color: colors.blue };
    case "agent":
      return isSubagent(file)
        ? { icon: glyph.subagent, color: colors.magenta }
        : { icon: glyph.agents, color: colors.blue };
    case "skill":
      return isBuiltin(file) || isGlobal(file)
        ? { icon: glyph.skill, color: colors.orange }
        : { icon: glyph.skillProject, color: colors.pink };
    case "command":
      return isGlobal(file)
        ? { icon: glyph.command, color: colors.sky }
        : { icon: glyph.commandProject, color: colors.cyan };
    case "partial":
      return { icon: glyph.partial, color: colors.yellow };
    case "markdown":
      return { icon: glyph.markdown, color: colors.muted };
  }
}

function coreIcon(file: string) {
  const name = path.basename(file);
  if (name === "COLLAB.md") return glyph.collab;
  if (name === "ROUTING.md") return glyph.routing;
  return glyph.core;
}

function expand(value: string) {
  const clean = value.replace(/^file:\/\//, "").split(/[?#]/, 1)[0];
  return clean.startsWith("~/") ? path.join(homedir(), clean.slice(2)) : clean;
}

function agentPrompts(): Prompts {
  const config = Schema.decodeUnknownSync(Config)(
    JSON.parse(readFileSync(path.join(configRoot, "opencode.json"), "utf8")),
  );
  return Object.fromEntries(
    Object.entries(config.agents ?? {}).flatMap(([name, agent]) => {
      if (typeof agent.system !== "string") return [];
      const files = [...agent.system.matchAll(/\{file:([^}]+)\}/g)].map(([, file]) =>
        path.resolve(configRoot, file.startsWith("~/") ? path.join(homedir(), file.slice(2)) : file),
      );
      return files.length > 0 ? [[name, files]] : [];
    }),
  );
}

function open(context: Context, entry: Item) {
  if (!entry.builtin) return edit(context, entry.path);
  const file = path.join(snapshots, `${entry.builtin.id}.md`);
  try {
    mkdirSync(snapshots, { recursive: true });
    writeFileSync(file, entry.builtin.content);
  } catch (error) {
    return fail(context, error instanceof Error ? error.message : `cannot write ${file}`);
  }
  edit(context, file);
}
