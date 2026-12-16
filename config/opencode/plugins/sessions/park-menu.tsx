import { eligible } from "./roles.ts";
import { message, type Context, type Session } from "./source.ts";
import { tag } from "./tags.ts";

const choices = [
  ["", "manual", "Manual"],
  ["", "time", "Until a time", "When should it wake?"],
  ["", "soak", "Soak", "How long should it wait?"],
  ["", "blocked", "Another session", "Which session and what result?"],
  ["", "check", "Automatic check", "What should it verify? Describe it in words."],
  ["", "custom", "Custom", "What should wake it?"],
  ["Focus", "work", "Work"],
  ["Focus", "personal", "Personal"],
  ["Focus", "backburner", "Backburner"],
  ["QA", "qa-desk", "Desk QA"],
  ["QA", "qa-phone", "Phone QA"],
  ["Capacity", "usage", "Provider capacity", "Which provider or account?"],
  ["Capacity", "council", "Council capacity", "Which council seats?"],
] as const;

function available(session: Session) {
  return (
    eligible(session) &&
    !session.id.startsWith("ses_aut_") &&
    !session.revert &&
    !tag(session.title)?.flags.includes("refusals") &&
    session.metadata?.park === undefined
  );
}

function shown(context: Context) {
  const route = context.ui.router.current();
  if (route.type !== "session") return;
  const session = context.data.session.get(route.sessionID);
  return session?.id === route.sessionID && available(session) ? session : undefined;
}

function field(context: Context, title: string, question?: string) {
  async function ask(value?: string, issue?: string): Promise<string | undefined> {
    const input = await context.ui.dialog.prompt({
      title,
      description: [question, issue].filter(Boolean).join("\n"),
      placeholder: question ? undefined : "Note (optional)",
      value,
    });
    if (input === undefined) return;
    const text = input.trim();
    if (question && !text) return ask("", "A response is required.");
    if (Array.from(text).length > 500) return ask(input, "Use at most 500 characters.");
    return text;
  }
  return ask();
}

async function request(context: Context, session: Session) {
  const sessionID = session.id;
  const directory = session.location.directory;
  const choice = await context.ui.dialog.select({
    title: "Park session",
    placeholder: "Filter park types…",
    options: choices.map(([category, kind, title, question]) => ({
      category,
      title,
      value: { kind, title, question },
    })),
  });
  if (!choice) return;
  const { kind, title, question } = choice;
  const detail = question && (await field(context, `Park · ${title}`, question));
  if (question && !detail) return;
  const note = await field(context, `Send park request · ${title}`);
  if (note === undefined) return;

  const live = await context.client.session.get({ sessionID });
  const current = shown(context);
  if (
    current?.id !== sessionID ||
    current.location.directory !== directory ||
    live.id !== sessionID ||
    live.location.directory !== directory ||
    !available(live)
  ) {
    context.ui.toast.show({ message: "Session changed. Park request not sent.", variant: "warning" });
    return;
  }
  const text =
    "Load the `park` skill and follow it. Park this session using these choices:\n" +
    JSON.stringify({ kind, detail, note: note || undefined });
  await context.client.session.prompt({ sessionID, text, delivery: "queue" });
  context.ui.toast.show({ message: "Park request sent", variant: "success" });
}

export function park(context: Context) {
  return {
    id: "sessions.park",
    title: "Park…",
    description: "Choose when this session should wake",
    group: "Session",
    palette: true,
    slash: { name: "park" },
    enabled: () => !!shown(context),
    run: async () => {
      const session = shown(context);
      if (!session) return;
      try {
        await request(context, session);
      } catch (error) {
        context.ui.toast.show({ title: "Couldn’t confirm park request", message: message(error), variant: "error" });
      }
    },
  } as const;
}
