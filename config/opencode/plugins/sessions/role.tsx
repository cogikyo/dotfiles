import { RGBA } from "@opentui/core";
import { createSignal } from "solid-js";
import { pinned } from "../retitle/rpc.ts";
import { colors } from "../statusline/palette.ts";
import {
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

function confirm(context: Context, { next, summary }: { next: Assignment | null; summary: string }) {
  return context.ui.dialog.confirm({
    title: next ? `Save role · ${roles[kind(next)].label}` : "Clear session role?",
    message: `${summary}\nPermissions stay unchanged.`,
    label: { confirm: next ? "Save" : "Clear" },
  });
}

const notices = {
  saved: undefined,
  stale: "Session changed. Reopen /role to review it.",
  unconfirmed: "Couldn’t confirm the role or title. Reopen /role.",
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
  if (!(await confirm(context, change))) return;
  if (!live()) return stale();
  const result = await context.client.rpc(api).setRole({ ...expected, next: change.next }, options);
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
