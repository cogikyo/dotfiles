import { RGBA } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { createSignal, For } from "solid-js";
import { api as drive, type DriveState } from "../drive/rpc.ts";
import { pinned } from "../retitle/rpc.ts";
import { colors } from "../statusline/palette.ts";
import {
  appointment,
  eligible,
  kind,
  naming,
  pins,
  propose,
  recover,
  roles,
  unchanged,
  type Assignment,
  type Role,
} from "./roles.ts";
import { api } from "./rpc.ts";
import { message, type Context, type Session } from "./source.ts";
import { split } from "./tags.ts";

export const roleColors = {
  [roles.owner.icon]: colors.orange,
  [roles.coordinator.icon]: colors.sky,
  [roles.task.icon]: colors.blue,
  [roles.ongoing.icon]: colors.brightBlue,
};

const choices = [
  ["owner", "Permanent · ONEWORD"],
  ["coordinator", "Feature set · NAME PM"],
  ["task", "Task · Title Case"],
  ["ongoing", "Until retired · Title Case"],
] as const;

function shown(context: Context) {
  const route = context.ui.router.current();
  if (route.type !== "session") return;
  const session = context.data.session.get(route.sessionID);
  return session && session.id === route.sessionID && eligible(session) ? session : undefined;
}

type Flags = { pinned: boolean; orchestrator: boolean };

const flags = (title: string | undefined, assignment?: Assignment): Flags => ({
  pinned: pins(title, assignment),
  orchestrator: pinned(title),
});

function mode(was: Flags, now: Flags, subject: string) {
  const effects = [
    was.pinned !== now.pinned && (now.pinned ? "pins the title" : "unpins the title"),
    was.orchestrator !== now.orchestrator &&
      (now.orchestrator ? "enables Orchestrator mode" : "ends Orchestrator mode"),
  ].filter((effect): effect is string => Boolean(effect));
  return effects.length ? `\n${subject} ${effects.join(" and ")}.` : "";
}

async function scope(
  context: Context,
  session: Pick<Session, "id" | "title"> & { was: Flags },
  choice: Role,
  { value, description = "Enter the scope to preview the session title." }: { value: string; description?: string },
): Promise<{ next: Assignment; summary: string } | undefined> {
  const input = await context.ui.dialog.prompt({ title: `${roles[choice].label} scope`, description, value });
  if (input === undefined) return;
  const next = propose(session.id, choice, input);
  const name = naming(next, session.title ?? "");
  if (name.issue) return scope(context, session, choice, { value: input, description: name.issue });
  const summary =
    `Scope: ${next.scope}\n${name.matches ? "Keep title" : "Rename to"}: ${name.proposed}` +
    mode(session.was, flags(name.proposed, next), roles[choice].label);
  return { next, summary };
}

function pick(context: Context, current: Assignment | null) {
  const selected = current && kind(current);
  const focused = RGBA.clone(context.theme.surface("dialog").text.action.primary.focused);
  return context.ui.dialog.select<Role | "clear">({
    title: `Session role · ${selected ? roles[selected].label : "Unassigned"}`,
    placeholder: "Filter roles…",
    current: selected ?? undefined,
    options: [
      ...choices.map(([value, footer]) => {
        const { icon, label } = roles[value];
        const [active, setActive] = createSignal(false);
        return {
          value,
          title: `${icon} ${label}`,
          footer,
          fg: focused,
          gutter: (color: RGBA) => {
            setActive(color === focused);
            return <text fg={color}>{value === selected ? "▪" : " "}</text>;
          },
          titleView: () => (
            <span>
              <span style={{ fg: active() ? undefined : roleColors[icon] }}>{icon}</span>
              {` ${label}`}
            </span>
          ),
        };
      }),
      ...(current ? [{ value: "clear" as const, title: "Clear role", footer: "Keep title" }] : []),
    ],
  });
}

const actions = [
  { label: "Save and enable Drive", value: "enable" },
  { label: "Save with Drive off", value: "save" },
  { label: "Cancel", value: undefined },
] as const;

function offer(context: Context, title: string, summary: string) {
  const dialog = context.ui.dialog;
  return new Promise<(typeof actions)[number]["value"]>((resolve) => {
    const choose = (index: number) => {
      resolve(actions[index].value);
      dialog.clear();
    };
    dialog.show(
      () => {
        const theme = context.theme.surface("dialog");
        const dimensions = useTerminalDimensions();
        const [active, setActive] = createSignal(0);
        const move = (step: number) => () => {
          setActive((i) => (i + step + actions.length) % actions.length);
        };
        context.keymap.layer(() => ({
          mode: "modal",
          commands: [
            { bind: "return", run: () => choose(active()) },
            ...["left", "up", "shift+tab"].map((bind) => ({ bind, run: move(-1) })),
            ...["right", "down", "tab"].map((bind) => ({ bind, run: move(1) })),
          ],
        }));
        return (
          <box paddingX={3} paddingBottom={1} gap={1}>
            <box flexDirection="row" justifyContent="space-between">
              <text fg={theme.text.base}>{title}</text>
              <text fg={theme.text.muted} onMouseUp={() => dialog.clear()}>
                esc
              </text>
            </box>
            <text fg={theme.text.muted}>
              {summary}
              {"\nPermissions stay unchanged."}
            </text>
            <box flexDirection={dimensions().width < 60 ? "column" : "row"} justifyContent="flex-end">
              <For each={actions}>
                {(action, index) => (
                  <box
                    paddingX={1}
                    backgroundColor={active() === index() ? theme.background.action.primary.focused : undefined}
                    onMouseOver={() => setActive(index())}
                    onMouseUp={() => choose(index())}
                  >
                    <text fg={active() === index() ? theme.text.action.primary.focused : theme.text.muted}>
                      {action.label}
                    </text>
                  </box>
                )}
              </For>
            </box>
          </box>
        );
      },
      () => resolve(undefined),
    );
  });
}

async function confirm(
  context: Context,
  current: Assignment | null,
  { next, summary }: { next: Assignment | null; summary: string },
  state?: DriveState,
) {
  const title = next ? `Save role · ${roles[kind(next)].label}` : "Clear session role?";
  if (appointment(current, next) && state?.status === "off" && state.at === undefined)
    return offer(context, title, summary);
  const notice =
    !state || state.status === "unavailable"
      ? "Drive and permissions stay unchanged."
      : `Drive stays ${state.status}. Permissions stay unchanged.`;
  const confirmed = await context.ui.dialog.confirm({
    title,
    message: `${summary}\n${notice}`,
    label: { confirm: next ? "Save" : "Clear" },
  });
  return confirmed ? "save" : undefined;
}

const notices = {
  saved: undefined,
  enabled: undefined,
  stale: "Session changed. Reopen /role to review it.",
  unconfirmed: "Couldn’t confirm the role or title. Drive unchanged. Reopen /role.",
  preserved: "Role saved. Kept the newer Drive setting.",
  unavailable: "Role saved. Drive unavailable and unchanged.",
  uncertain: "Role saved. Couldn’t confirm Drive. Check its state.",
};

async function edit(context: Context, session: Session) {
  const { id: sessionID, title } = session;
  const directory = session.location.directory;
  const options = { location: { directory } };
  const current = recover(session) ?? null;
  const expected = { sessionID, title, current };
  const was = flags(title, current ?? undefined);
  const live = () => {
    const now = shown(context);
    return now?.location.directory === directory && unchanged(now, expected);
  };
  const stale = () => context.ui.toast.show({ message: notices.stale, variant: "warning" });
  const choice = await pick(context, current);
  if (!choice) return;
  if (!live()) return stale();
  const change =
    choice === "clear"
      ? { next: null, summary: `Keep the current title.${mode(was, flags(title), "Clearing the role")}` }
      : await scope(context, { id: sessionID, title, was }, choice, {
          value: current?.scope ?? split(title ?? "").plain,
        });
  if (!change) return;
  const state = await context.client
    .rpc(drive)
    .states({ rootIDs: [sessionID] }, options)
    .then(({ states }) => states.find((entry) => entry.root === sessionID))
    .catch(() => undefined);
  if (!live()) return stale();
  if (context.keymap.mode.current() === "modal") return;
  const action = await confirm(context, current, change, state);
  if (!action) return;
  if (!live()) return stale();
  const result = await context.client
    .rpc(api)
    .setRole({ ...expected, next: change.next, enableDrive: action === "enable" }, options);
  const notice = notices[result];
  if (notice) context.ui.toast.show({ message: notice, variant: "warning" });
}

export function role(context: Context) {
  return {
    id: "sessions.role",
    title: "Set session role",
    description: "Assign or clear a role",
    group: "Session",
    palette: true,
    slash: { name: "role" },
    enabled: () => !!shown(context),
    run: async () => {
      const session = shown(context);
      if (!session) return;
      try {
        await edit(context, session);
      } catch (error) {
        context.ui.toast.show({ title: "Couldn’t confirm /role", message: message(error), variant: "error" });
      }
    },
  } as const;
}
