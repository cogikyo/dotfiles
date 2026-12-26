import { createMemo, Show } from "solid-js";
import { activeForm } from "../question/native.ts";
import { Action, Rail } from "../question/sidebar.tsx";
import { colors } from "../statusline/palette.ts";
import { feedback } from "./decision.ts";
import { prose } from "./park-detail.ts";
import { fits, glyph, parked, tone, validReason, type Wake } from "./park.ts";
import { eligible, leads } from "./roles.ts";
import { api, refusal, stoppedPark } from "./rpc.ts";
import type { Context, Session } from "./source.ts";
import { tag } from "./tags.ts";

const unavailable = { message: "This session can’t be parked", variant: "warning" } as const;
const notices = {
  parked: { message: "Parked without waking the session", variant: "success" },
  proposed: undefined,
  queued: { message: "Park request sent", variant: "success" },
  stale: { message: "Park not sent. The session changed or has an open decision.", variant: "warning" },
  child_session: unavailable,
  refusals: unavailable,
  failed: {
    title: "Couldn’t confirm park request",
    message: "Check the session before trying again.",
    variant: "error",
  },
} as const;

const unparkable = { message: "This session can’t be unparked", variant: "warning" } as const;
const releases = {
  released: { message: "Session unparked", variant: "success" },
  held: { message: "Unparked. Work stays on hold until you reply here.", variant: "info" },
  stopped: { message: "Still parked. You stopped this session. Reply here to resume it.", variant: "warning" },
  stale: { message: "Not unparked. The session changed or its park ended.", variant: "warning" },
  child_session: unparkable,
  refusals: unparkable,
  failed: { title: "Couldn’t confirm unpark", message: "Check the session before trying again.", variant: "error" },
} as const;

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
  ["QA", "review", "External review", "Who is reviewing it?"],
  ["Capacity", "usage", "Provider capacity", "Which provider or account?"],
] as const;

const changes = [...choices, ["", "dependency", "Dependency", "What will you confirm?"] as const];
type Choice = (typeof changes)[number];
const alternatives: Partial<Record<Wake["kind"], Choice[1][]>> = {
  blocked: ["dependency", "manual"],
  dependency: ["blocked", "check"],
  review: ["dependency", "blocked"],
  check: ["dependency", "blocked"],
  time: ["soak", "manual"],
  soak: ["time", "check"],
  usage: ["time", "manual"],
  work: ["personal", "backburner"],
  personal: ["work", "backburner"],
  backburner: ["manual", "time"],
  manual: ["time", "backburner"],
};

export async function revise(context: Context, id: string, wake: Wake) {
  const other =
    wake.kind === "qa" ? [wake.on === "desk" ? "qa-phone" : "qa-desk", "manual"] : (alternatives[wake.kind] ?? []);
  const dialog = context.ui.dialog;
  const types = changes.map(([category, kind, title]) => ({ category, title, value: kind }));
  const pick = await dialog.select<string>({
    title: "Request changes",
    options: [
      { title: "Change reason…", value: "reason" },
      { title: "Write feedback…", value: "feedback" },
      ...other.map((value) => ({
        title: types.find((item) => item.value === value)!.title,
        value,
        category: "Instead",
      })),
      { title: "All park types…", value: "all", category: "Instead" },
    ],
  });
  const kind = pick === "all" ? await dialog.select({ title: "Change park type", options: types }) : pick;
  if (!kind) return;
  const choice = changes.find(([, key]) => key === kind);
  const prefix = choice ? `Change type to ${choice[2]}` : kind === "reason" ? "Change reason" : "";
  if (choice && !choice[3]) return prefix;
  const question = choice?.[3] ?? (kind === "reason" ? "New park reason" : "What should change?");
  async function ask(previous?: string, issue?: string): Promise<string | undefined> {
    const value = await dialog.prompt({
      title: choice?.[2] ?? (prefix || "Request changes"),
      description: issue ?? question,
      value: previous,
    });
    if (value === undefined) return;
    const text = prefix ? `${prefix}: ${value.trim()}` : value.trim();
    const problem = feedback(id, value) ?? feedback(id, text);
    if (problem) return ask(value, problem);
    if (kind === "reason" && !validReason(value.trim())) return ask(value, "Use one line of at most 120 characters.");
    return text;
  }
  return ask();
}

function reachable(session: Session) {
  return (
    eligible(session) &&
    !session.id.startsWith("ses_aut_") &&
    !session.revert &&
    !tag(session.title)?.flags.includes("refusals")
  );
}

const available = (session: Session) => reachable(session) && !leads(session) && session.metadata?.park === undefined;

function viewed(context: Context) {
  const route = context.ui.router.current();
  if (route.type !== "session") return;
  const session = context.data.session.get(route.sessionID);
  return session?.id === route.sessionID && reachable(session) ? session : undefined;
}

function shown(context: Context) {
  const session = viewed(context);
  return session && available(session) ? session : undefined;
}

function held(context: Context) {
  const session = viewed(context);
  const record = parked(session?.metadata);
  return session && record ? { session, record } : undefined;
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
    if (!fits(text)) return ask(input, "Use at most 32 KiB.");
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
    context.ui.toast.show(notices.stale);
    return;
  }
  const result = await context.client
    .rpc(api)
    .park({ sessionID, kind, detail, note: note || undefined, at: Date.now() }, { location: { directory } })
    .catch((error: unknown) => {
      if (!refusal(error)) throw error;
      return error;
    });
  const notice = notices["type" in result ? result.type : result.route];
  if (notice) context.ui.toast.show(notice);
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
      } catch {
        context.ui.toast.show(notices.failed);
      }
    },
  } as const;
}

export function unpark(context: Context) {
  return {
    id: "sessions.unpark",
    title: "Unpark",
    description: "End this session’s park and wake it now",
    group: "Session",
    palette: true,
    slash: { name: "unpark" },
    enabled: () => !!held(context),
    run: async () => {
      const target = held(context);
      if (target) await release(context, target);
    },
  } as const;
}

async function release(context: Context, { session, record }: NonNullable<ReturnType<typeof held>>) {
  const result = await context.client
    .rpc(api)
    .unpark({ sessionID: session.id, parkedAt: record.at }, { location: { directory: session.location.directory } })
    .then(
      (reply) => (reply.held ? "held" : "released"),
      (error: unknown) => (stoppedPark(error) ? "stopped" : refusal(error) ? error.type : "failed"),
    );
  context.ui.toast.show(releases[result]);
}

function covered({ data }: Context, session: Session) {
  if (data.session.form.list("global", session.location)?.length) return true;
  return [session.id, ...data.session.family(session.id)].some(
    (id) => data.session.permission.list(id)?.length || activeForm(data.session.form, id),
  );
}

export function ParkBar(props: { context: Context }) {
  const theme = () => props.context.theme;
  const target = createMemo(
    () => {
      const found = held(props.context);
      return found && !covered(props.context, found.session) ? found : undefined;
    },
    undefined,
    {
      equals: (a, b) =>
        a?.session.id === b?.session.id &&
        a?.session.location.directory === b?.session.location.directory &&
        a?.record.at === b?.record.at,
    },
  );
  return (
    <Show when={target()} keyed>
      {(found) => {
        const { record } = found;
        const color = colors[tone[record.wake.kind]];
        return (
          <box marginBottom={1} flexShrink={0}>
            <Rail borderColor={color} backgroundColor={theme().background.raised.base}>
              <box flexDirection="row" gap={2}>
                <text fg={theme().text.base} wrapMode="word" flexGrow={1} flexShrink={1} minWidth={0}>
                  <span style={{ fg: color }}>{glyph(record.wake)} </span>
                  <b>Parked</b>
                  <span style={{ fg: theme().text.muted }}>{` · ${prose(record, record.why)}`}</span>
                </text>
                <box width={10} flexShrink={0}>
                  <Action
                    context={props.context}
                    choice="compact"
                    primary
                    label="Unpark"
                    run={() => void release(props.context, found)}
                  />
                </box>
              </box>
            </Rail>
          </box>
        );
      }}
    </Show>
  );
}
