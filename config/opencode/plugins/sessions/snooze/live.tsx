import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Action } from "../../question/sidebar.tsx";
import { colors } from "../../statusline/palette.ts";
import { api } from "../rpc.ts";
import type { Context } from "../source.ts";
import { title } from "../tags.ts";
import { moon, open, read } from "./picker.tsx";
import { timing } from "./terms.ts";

export type Projects = ReturnType<typeof projects>;
export function projects(context: Context) {
  const [view, set] = createSignal<Awaited<ReturnType<typeof read>>>();
  let sequence = 0;
  let warned = false;
  let timer: ReturnType<typeof setTimeout>;
  const update = async (issued: number) => {
    const attention = await rpc.snoozeAttention({}).catch(() => undefined);
    if (issued !== sequence || !attention) return;
    if (attention.idle) {
      warned = false;
      return;
    }
    const fresh = await read(context).catch(() => undefined);
    if (issued !== sequence || !fresh) return;
    set(fresh);
    if (attention.wake && !warned)
      context.ui.toast.show({
        variant: "warning",
        title: "Project Snooze",
        message: "Check handoff. No affected session is visible.",
      });
    warned = attention.wake;
  };
  const refresh = () => {
    const issued = ++sequence;
    clearTimeout(timer);
    set(undefined);
    timer = setTimeout(() => void update(issued), 150);
  };
  const rpc = context.client.rpc(api);
  const off = [
    rpc.events.on("snoozesChanged", refresh),
    ...(
      [
        "server.connected",
        "plugin.updated",
        "session.created",
        "session.archived",
        "session.unarchived",
        "session.metadata.updated",
        "session.renamed",
        "session.moved",
        "session.deleted",
        "session.forked",
        "session.revert.staged",
        "session.revert.cleared",
        "session.revert.committed",
      ] as const
    ).map((type) => context.data.on(type, refresh)),
  ];
  refresh();
  const poll = setInterval(refresh, 55_000);
  onCleanup(() => {
    sequence++;
    clearTimeout(timer);
    clearInterval(poll);
    off.forEach((stop) => stop());
  });
  return (id: string) => {
    const current = view();
    const root = current?.rows.get(id)?.root;
    if (!current || !root) return;
    const group = current.roster.groups.find((row) =>
      row.phase === "active" ? row.members.includes(id) : row.owner_id === id,
    );
    if (!group && !root.recovery) return;
    const state = group?.phase === "proposed" ? "Review" : "Snoozing";
    const repair = root.recovery === "peer" ? "Check wake peer" : root.recovery && "Check handoff";
    const label = `${moon} ${repair || state}${group ? ` · ${group.members.length}` : ""}`;
    const detail = group && "wake" in group ? `${group.why} · ${timing(group.wake, (peer) => peer)}` : "";
    const owner = group && "owner_id" in group && current.rows.get(group.owner_id);
    const caption =
      owner && group?.phase === "active" && !repair
        ? `${moon} ${title(owner.session)} · ${group.members.length}`
        : label;
    return { group, label, caption, detail, root };
  };
}

export function ProjectBar(props: { context: Context; id: string; projects: Projects }) {
  const shown = createMemo(() => props.projects(props.id));
  return (
    <Show when={shown()}>
      {(found) => (
        <box paddingX={1} flexShrink={0} marginBottom={1}>
          <box flexDirection="row" gap={2}>
            <text fg={colors.brightBlue} wrapMode="word" flexGrow={1} flexShrink={1} minWidth={0}>
              <b>{found().label}</b>
              <span style={{ fg: props.context.theme.text.muted }}> {found().detail}</span>
            </text>
            <Show when={found().group}>
              <box width={12} flexShrink={0}>
                <Action
                  context={props.context}
                  choice="compact"
                  label="Project…"
                  run={() => void open(props.context, props.id)}
                />
              </box>
            </Show>
          </box>
        </box>
      )}
    </Show>
  );
}
