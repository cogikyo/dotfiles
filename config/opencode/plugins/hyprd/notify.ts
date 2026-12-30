import { Plugin } from "@opencode/plugin/tui";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import * as mail from "../mail/mail.ts";
import { api as questions, hasRunner } from "../question/rpc.ts";
import { filtered, api as sessions } from "../sessions/rpc.ts";
import { tag } from "../sessions/tags.ts";
import { store } from "./focus.ts";
import { locked, request, SOCKET } from "./socket.ts";

type Data = Plugin.Context["data"];
type Client = Plugin.Context["client"];
type Session = NonNullable<ReturnType<Data["session"]["get"]>>;
type Asks = {
  permissions: Awaited<ReturnType<Client["permission"]["list"]>>;
  forms: Awaited<ReturnType<Client["session"]["form"]["list"]>>;
};

const TICK_MS = 60_000;
const ASK_MS = 30 * 60_000;
const IDLE_MS = 60 * 60_000;
const SYNC_MS = 10_000;
const NEAR_MS = 250;
const FAR_MS = 1_000;
const CLAIMS = `${process.env.XDG_RUNTIME_DIR ?? tmpdir()}/opencode-mail`;
const LINE_MAX = 200; // Keeps the JSON request within hyprd's single 4096-byte Read.
const RECENT = 64;

type Kind = "permission" | "question" | "complete" | "idle" | "error" | "lane" | "viewed";

const pane = {
  kitty_pid: Number(process.env.KITTY_PID) || 0,
  kitty_window_id: Number(process.env.KITTY_WINDOW_ID) || 0,
};

function claim(id: string) {
  try {
    mkdirSync(CLAIMS, { recursive: true });
    // Multiple TUIs can receive the same inbox event; claim one desktop notice.
    writeFileSync(`${CLAIMS}/${id}`, `${process.pid}\n`, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

type Place = { focused: boolean; open: (id: string) => boolean; shown: () => string | undefined };

async function post(letter: mail.Mail, sessionID: string, { focused, open, shown }: Place, signal: AbortSignal) {
  const watching = focused && shown() === sessionID;
  const near = [sessionID, letter.from].some((id) => open(id) || shown() === id);
  if (!watching) await sleep(near ? NEAR_MS : FAR_MS, undefined, { signal }).catch(() => undefined);
  if (signal.aborted || !pane.kitty_pid || !pane.kitty_window_id || !claim(letter.id) || watching) return;
  send("lane", { title: letter.recipient, message: `${mail.glyphs[letter.kind]} ${letter.sender}: ${letter.subject}` });
}

const line = (text: string) =>
  Array.from(
    text
      .split("\n")
      .map((part) => part.trim())
      .find((part) => /[\p{L}\p{N}]/u.test(part)) ?? "",
  )
    .slice(0, LINE_MAX)
    .join("");

type Notice = { title?: string; message?: string };

function send(event: Kind, { title, message }: Notice = {}) {
  if (!pane.kitty_pid || !pane.kitty_window_id) return;
  const body = {
    source: "opencode",
    event,
    title: title && line(title),
    message: message && line(message),
    ...pane,
  };
  void request(SOCKET, `notify ${JSON.stringify(body)}`).catch(() => undefined);
}

function lane(session: Session) {
  const { lane: name, closed } = session.metadata ?? {};
  if (typeof name === "string") return name;
  if (closed && typeof closed === "object" && !Array.isArray(closed) && typeof closed.lane === "string")
    return closed.lane;
  return session.agent ?? "Lane";
}

const prompt = ({ title, fields: [field] }: Asks["forms"][number]) =>
  [field.description, field.title, title].map((text) => line(text ?? "")).find(Boolean);

const family = (data: Data, id: string) => [...new Set([id, ...data.session.family(id)])];

function reminder(data: Data, id: string, { permissions, forms }: Asks, shown: boolean) {
  const info = data.session.get(id);
  const title = info?.title;
  const members = family(data, id);
  const asks = [...permissions, ...forms].map((ask) => ask.id).toSorted();
  const idles = members.toSorted().map((member) => data.session.get(member)?.time.idle);
  const key = JSON.stringify([asks, idles, data.session.status(id)]);

  if (permissions[0]) return { key, kind: "permission" as const, after: ASK_MS, title, message: permissions[0].action };
  if (forms[0]) return { key, kind: "question" as const, after: ASK_MS, title, message: prompt(forms[0]) };
  const busy = members.some(
    (member) =>
      data.session.status(member) === "running" ||
      data.session.pending.list(member).some((item) => item.type !== "synthetic"),
  );
  if (!shown || busy || info?.time.idle === undefined || tag(title)?.state) return { key };
  return { key, kind: "idle" as const, after: IDLE_MS, title };
}

// Read the server: after a TUI restart, the store lacks background tabs' lane asks.
async function asked(client: Client, directories: string[], signal: AbortSignal): Promise<Asks | undefined> {
  const options = { signal: AbortSignal.any([AbortSignal.timeout(SYNC_MS), signal]) };
  const pages = await Promise.allSettled(
    directories.map(async (directory) =>
      Promise.all([
        client.permission.request.list({ location: { directory } }, options),
        client.form.list({ location: { directory } }, options),
      ]),
    ),
  );
  const read = pages.flatMap((page) => (page.status === "fulfilled" ? [page.value] : []));
  if (!read.length) return undefined;
  return {
    permissions: read.flatMap(([permissions]) => permissions.data),
    forms: read.flatMap(([, forms]) => forms.data),
  };
}

async function waiting(client: Client, data: Data, id: string, signal: AbortSignal) {
  const members = family(data, id);
  const directories = members.flatMap((member) => data.session.get(member)?.location.directory ?? []);
  const asks = await asked(client, [...new Set(directories)], signal);
  return [...(asks?.permissions ?? []), ...(asks?.forms ?? [])].some((ask) => members.includes(ask.sessionID));
}

function reminders(
  { data, client, ui }: Plugin.Context,
  signal: AbortSignal,
  shown: () => string | undefined,
  quiet: (id: string) => boolean,
) {
  const clocks = new Map<string, { key?: string; elapsed: number }>();
  const roots = () => {
    if (ui.tabs.enabled()) return [...new Set(ui.tabs.list().map((tab) => data.session.root(tab.sessionID)))];
    const id = shown();
    return id ? [id] : [];
  };
  const check = (id: string, paused: boolean, { permissions, forms }: Asks) => {
    const clock = clocks.get(id);
    if (!clock) return;
    const members = new Set(family(data, id));
    const asks = {
      permissions: permissions.filter((ask) => members.has(ask.sessionID)),
      forms: forms.filter((ask) => members.has(ask.sessionID)),
    };
    const due = reminder(data, id, asks, shown() === id);
    if (due.key !== clock.key || !due.kind || quiet(id)) {
      clock.key = due.key;
      clock.elapsed = 0;
      return;
    }
    if (!paused) clock.elapsed += TICK_MS;
    if (clock.elapsed < due.after) return;
    clock.elapsed = 0;
    send(due.kind, due);
  };
  const tick = async () => {
    const open = roots();
    for (const id of clocks.keys()) if (!open.includes(id)) clocks.delete(id);
    for (const id of open) if (!clocks.has(id)) clocks.set(id, { elapsed: 0 });
    const directories = open.flatMap((id) =>
      family(data, id).flatMap((member) => data.session.get(member)?.location.directory ?? []),
    );
    if (!directories.length) return;
    const [paused, asks] = await Promise.all([locked(), asked(client, [...new Set(directories)], signal)]);
    if (signal.aborted || !asks) return;
    for (const id of open) check(id, paused === true, asks);
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  signal.addEventListener("abort", () => clearInterval(timer));

  return () => {
    const id = shown();
    const clock = id ? clocks.get(id) : undefined;
    if (clock) clock.elapsed = 0;
  };
}

function reply(data: Data, id: string) {
  const last = data.session.message.list(id).findLast((message) => message.type === "assistant");
  if (last?.type !== "assistant") return undefined;
  return (
    last.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
      .trim() || undefined
  );
}

// Completed lanes already sent notices; their root wake turn needs no duplicate.
function woke(data: Data, event: { id: string; data: { sessionID: string } }) {
  const all = data.session.message.list(event.data.sessionID);
  const end = all.findIndex((message) => message.id === event.id.replace(/^evt_/, "msg_"));
  const messages = end < 0 ? all : all.slice(0, end);
  const start = messages.findLastIndex((message) => message.type === "idle");
  const turn = messages.slice(start + 1);
  if (start < 0 || turn.some((message) => message.type === "user")) return false;
  const notices = turn.filter((message) => message.type === "synthetic" && message.metadata?.source === "subagent");
  return notices.length > 0 && notices.every((message) => message.metadata?.state === "completed");
}

export default Plugin.define({
  id: "notify",
  setup(context) {
    const { data, client, ui } = context;
    const seen = new Set<string>();
    const ended = new Set<string>();
    const inflight = new Map<string, Set<object>>();
    const opened = new Set<string>();
    const [focus, setFocus] = store(context);
    const abort = new AbortController();

    const root = async (sessionID: string): Promise<string> => {
      if (!data.session.get(sessionID)) await data.session.sync(sessionID).catch(() => undefined);
      const parent = data.session.get(sessionID)?.parentID;
      return parent ? root(parent) : sessionID;
    };
    const shown = () => {
      const route = ui.router.current();
      return route.type === "session" ? data.session.root(route.sessionID) : undefined;
    };
    const open = (id: string) =>
      ui.tabs.enabled() ? ui.tabs.list().some((tab) => tab.sessionID === id) : shown() === id;
    const quiet = (id: string) => !open(id) || (focus.focused && shown() === id);
    const title = (id: string) => data.session.get(id)?.title;
    const reset = reminders(context, abort.signal, shown, quiet);

    const ask = async (kind: "permission" | "question", id: string, sessionID: string, label?: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const top = await root(sessionID);
      if (!abort.signal.aborted && !quiet(top)) send(kind, { title: title(top), message: label });
    };

    // Only run and secret cards alert here. Other cards wait in the session until it goes idle.
    const cards = async () => {
      const rpc = client.rpc(questions);
      while (!abort.signal.aborted) {
        try {
          for await (const { data: card } of rpc.events.subscribe("changed", { signal: abort.signal })) {
            if (seen.has(card.id)) continue;
            const { questions: rows } = await rpc.list({ root: card.root });
            const row = rows.find(({ id }) => id === card.id);
            if (row?.state === "open" && hasRunner(row)) await ask("question", row.id, row.asker, row.text);
          }
        } catch (error) {
          if (!abort.signal.aborted) console.error("notify: cards failed", error);
        }
        await sleep(SYNC_MS, undefined, { signal: abort.signal }).catch(() => undefined);
      }
    };
    void cards();

    const finish = async (sessionID: string, outcome: "succeeded" | "woke" | "failed", error = "") => {
      if (ended.has(sessionID)) return;
      ended.add(sessionID);
      const top = await root(sessionID);
      if (abort.signal.aborted || quiet(top)) return;
      if (top !== sessionID) {
        const child = data.session.get(sessionID);
        if (child && outcome !== "failed") send("lane", { title: title(top), message: `${lane(child)} done` });
        return;
      }
      if (outcome === "failed") return send("error", { title: title(top), message: error });
      if (outcome === "woke") return;
      const pending = await waiting(client, data, top, abort.signal);
      if (abort.signal.aborted || pending) return;
      send("complete", { title: title(top), message: reply(data, top) });
    };

    const onFocus = () => {
      setFocus((draft) => {
        draft.focused = true;
      });
      reset();
      send("viewed");
    };
    const onBlur = () =>
      setFocus((draft) => {
        draft.focused = false;
      });
    context.renderer.on("focus", onFocus);
    context.renderer.on("blur", onBlur);

    const dispose = [
      data.on("permission.asked", (event) => {
        void ask("permission", event.data.id, event.data.sessionID, event.data.action);
      }),
      data.on("permission.replied", (event) => seen.delete(event.data.requestID)),
      data.on("form.created", (event) => {
        void ask("question", event.data.form.id, event.data.form.sessionID, prompt(event.data.form));
      }),
      data.on("form.replied", (event) => seen.delete(event.data.id)),
      data.on("form.cancelled", (event) => seen.delete(event.data.id)),
      data.on("session.inbox.enqueued", ({ data: { sessionID, item } }) => {
        const letter = item.type === "synthetic" ? mail.read(item.payload.metadata) : undefined;
        if (letter) void post(letter, sessionID, { focused: focus.focused, open, shown }, abort.signal);
      }),
      data.on("session.execution.started", (event) => {
        ended.delete(event.data.sessionID);
        inflight.delete(event.data.sessionID);
      }),
      data.on("session.execution.succeeded", (event) => {
        inflight.delete(event.data.sessionID);
        // Read before any await: later events in the host batch can change the store.
        void finish(event.data.sessionID, woke(data, event) ? "woke" : "succeeded");
      }),
      data.on("session.execution.interrupted", (event) => inflight.delete(event.data.sessionID)),
      data.on("session.deleted", (event) => inflight.delete(event.data.sessionID)),
      data.on("session.execution.failed", (event) => {
        const sessionID = event.data.sessionID;
        const message = event.data.error.message;
        const alert = () => {
          if (abort.signal.aborted) return;
          ui.toast.show({ sessionID, title: "Session failed", message, variant: "error" });
          void finish(sessionID, "failed", message);
        };
        if (event.data.error.type !== filtered || data.session.get(sessionID)?.parentID) return alert();
        const token = {};
        inflight.set(sessionID, (inflight.get(sessionID) ?? new Set()).add(token));
        const settle = (first: boolean | null) => {
          const tokens = inflight.get(sessionID);
          if (!tokens?.delete(token)) return;
          if (!tokens.size) inflight.delete(sessionID);
          if (first === false || (first && opened.has(event.id))) return;
          if (first) opened.add(event.id);
          const [oldest] = opened;
          if (opened.size > RECENT && oldest) opened.delete(oldest);
          return alert();
        };
        client
          .rpc(sessions)
          .opening({ root: sessionID, idle: event.id.replace(/^evt_/, "msg_") })
          .then(settle, () => settle(null));
      }),
    ];

    return () => {
      abort.abort();
      context.renderer.off("focus", onFocus);
      context.renderer.off("blur", onBlur);
      dispose.toReversed().forEach((cleanup) => cleanup());
    };
  },
});
