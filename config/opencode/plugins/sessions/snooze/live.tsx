import { isDeepStrictEqual } from "node:util";
import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import { Action } from "../../question/sidebar.tsx";
import { colors } from "../../statusline/palette.ts";
import { api } from "../rpc.ts";
import type { Context } from "../source.ts";
import { tag, title } from "../tags.ts";
import { moon, open, read } from "./picker.tsx";
import { timing } from "./terms.ts";

type View = Awaited<ReturnType<typeof read>>;

function listen(context: Context, view: () => View | undefined, refresh: () => void, invalidate: () => void) {
  const { data } = context;
  const child = (id: string) => data.session.get(id)?.parentID;
  const identity = (id: string) => {
    const current = view();
    const shown = current?.roster.groups.some(
      (group) =>
        group.members.includes(id) ||
        ("owner_id" in group &&
          (group.owner_id === id || (group.wake.kind === "blocked" && group.wake.blocked_on === id))),
    );
    if (shown || current?.rows.get(id)?.root.recovery) invalidate();
    else refresh();
  };
  return [
    data.on("server.connected", invalidate),
    data.on("plugin.updated", invalidate),
    data.on("session.deleted", invalidate),
    data.on("session.forked", invalidate),
    data.on("session.created", ({ data: event }) => {
      if (!event.parentID) refresh();
    }),
    data.on("session.renamed", ({ data: event }) => {
      if (tag(event.title)?.flags.includes("refusals")) return invalidate();
      if (!child(event.sessionID)) identity(event.sessionID);
    }),
    data.on("session.metadata.updated", ({ data: { sessionID, metadata } }) => {
      if (child(sessionID)) return;
      const prior = view()?.rows.get(sessionID)?.session.metadata;
      if (
        metadata.closed !== undefined ||
        metadata.automation ||
        metadata.origin !== prior?.origin ||
        !isDeepStrictEqual(metadata.sessionRole, prior?.sessionRole)
      )
        return identity(sessionID);
      refresh();
    }),
    ...(["session.archived", "session.moved", "session.unarchived"] as const).map((type) =>
      data.on(type, ({ data: { sessionID } }) => {
        if (!child(sessionID)) invalidate();
      }),
    ),
    ...(["session.revert.staged", "session.revert.cleared", "session.revert.committed"] as const).map((type) =>
      data.on(type, ({ data: { sessionID } }) => {
        if (!child(sessionID)) refresh();
      }),
    ),
  ];
}

export type Projects = ReturnType<typeof projects>;
export function projects(context: Context) {
  const [view, set] = createSignal<View>();
  let sequence = 0;
  let completed = 0;
  let warned = false;
  let timer: ReturnType<typeof setTimeout>;
  const update = async (issued: number) => {
    const attention = await rpc.snoozeAttention({}).catch(() => undefined);
    if (issued !== sequence) return;
    if (!attention || attention.idle) {
      set(undefined);
      warned = false;
      return;
    }
    const fresh = await read(context).catch(() => undefined);
    if (issued !== sequence) return;
    completed = issued;
    set(fresh);
    if (!fresh) return;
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
    timer = setTimeout(() => void update(issued), 150);
  };
  const invalidate = () => {
    set(undefined);
    refresh();
  };
  const rpc = context.client.rpc(api);
  const off = [rpc.events.on("snoozesChanged", refresh), ...listen(context, () => untrack(view), refresh, invalidate)];
  refresh();
  const poll = setInterval(() => {
    if (completed !== sequence) set(undefined);
    refresh();
  }, 55_000);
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
