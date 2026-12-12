import { pinned } from "../retitle/rpc.ts";
import { eligible, kind, naming, propose, recover, roles, type Assignment, type Role } from "./roles.ts";
import { api } from "./rpc.ts";
import { message, type Context, type Session } from "./source.ts";
import { split } from "./tags.ts";

const choices = [
  ["owner", "Permanent · ONEWORD"],
  ["coordinator", "Milestone · NAME PM"],
  ["task", "Task · Title Case"],
  ["ongoing", "Until retired · ALL CAPS"],
] as const;

function shown(context: Context) {
  const route = context.ui.router.current();
  const session = route.type === "session" ? context.data.session.get(route.sessionID) : undefined;
  return session && eligible(session) ? session : undefined;
}

async function scope(
  context: Context,
  session: Pick<Session, "id" | "title">,
  choice: Role,
  { value, description = "Enter the scope to preview the session title." }: { value: string; description?: string },
): Promise<{ next: Assignment; summary: string } | undefined> {
  const input = await context.ui.dialog.prompt({ title: `${roles[choice].label} scope`, description, value });
  if (input === undefined) return;
  const next = propose(session.id, choice, input);
  const name = naming(next, session.title ?? "");
  if (name.issue) return scope(context, session, choice, { value: input, description: name.issue });
  let summary = `Scope: ${next.scope}\n${name.matches ? "Keep title" : "Rename to"}: ${name.proposed}`;
  if (pinned(name.proposed) !== pinned(session.title))
    summary += pinned(name.proposed)
      ? "\nALL CAPS pins the title and enables Orchestrator mode."
      : "\nTitle Case unpins the title and ends Orchestrator mode.";
  return { next, summary };
}

function pick(context: Context, current: Assignment | null) {
  const selected = current && kind(current);
  return context.ui.dialog.select<Role | "clear">({
    title: `Session role · ${selected ? roles[selected].label : "Unassigned"}`,
    placeholder: "Filter roles…",
    current: selected ?? undefined,
    options: [
      ...choices.map(([value, footer]) => ({
        value,
        title: `${roles[value].icon} ${roles[value].label}`,
        footer,
      })),
      ...(current ? [{ value: "clear" as const, title: "Clear role", footer: "Keep title" }] : []),
    ],
  });
}

async function edit(context: Context, session: Session) {
  const { id: sessionID, title } = session;
  const current = recover(session) ?? null;
  const choice = await pick(context, current);
  if (!choice) return;
  const change =
    choice === "clear"
      ? { next: null, summary: "Keep the current title." }
      : await scope(context, { id: sessionID, title }, choice, { value: current?.scope ?? split(title ?? "").plain });
  if (!change) return;
  const { next, summary } = change;
  const confirmed = await context.ui.dialog.confirm({
    title: next ? `Save role · ${roles[kind(next)].label}` : "Clear session role?",
    message: `${summary}\nDrive and permissions stay unchanged.`,
    label: { confirm: next ? "Save" : "Clear" },
  });
  if (!confirmed) return;
  const live = shown(context);
  const saved =
    live?.id === sessionID &&
    (await context.client
      .rpc(api)
      .setRole({ sessionID, title, current, next }, { location: { directory: live.location.directory } }));
  if (!saved) context.ui.toast.show({ message: "Session changed. Reopen /role to review it.", variant: "warning" });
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
        context.ui.toast.show({ title: "/role failed", message: message(error), variant: "error" });
      }
    },
  } as const;
}
