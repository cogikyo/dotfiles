import { realpathSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Plugin } from "@opencode/plugin";
import { Effect, Fiber, Schema } from "effect";
import { field } from "./field.ts";
import { connect, decisions, type Guards } from "./host.ts";
import { Input, Notice } from "./letter.ts";
import { Receipts, type Request } from "./receipts.ts";
import { api } from "./rpc.ts";
import { parked, preview, status } from "./status.ts";
import { current, located, mailbox } from "./store.ts";
import type { Local } from "./triage.ts";

const description = [
  "Send a message to the agent in another top-level session.",
  "Routine info waits for the next natural step, or about 10 minutes if the target is an idle, unparked Owner, PM or Maintainer. An ask, urgent mail or the first reply to a blocking ask can wake an eligible idle session once.",
  "While the target is parked, a small model reads each letter once. It wakes the session only if the letter needs action before the park ends or brings a result the session waits for. Otherwise the letter stays unread until the park ends. Routine info gets the same check during a short work wait.",
  "Mail waits through open decisions, but urgent mail does wake a session whose only open decision is its Workflow card. The card stays open. A receipt confirms storage only, not delivery, reading or approval.",
  "Use kind info for a handoff that needs no response and ask only when your work depends on the reply. Answer each ask with replyTo set to its mail ID. A follow-up to mail you sent is a new send without replyTo.",
  "Say in one to three sentences what the target must do or what changed, and why. Quote any decision of Cullyn's in his latest exact words, with its message or card ID and anything he said later that changes it. If there's more to find out, end with a `Look into:` line naming exact commits, files or IDs. Send no mail that only acknowledges or confirms receipt. Settle a shared instruction once before fanning it out, and send it only to affected owners.",
  "Only open top-level sessions can send or receive mail. Close a session only after its final handoff.",
  "Subjects are one line of at most 80 characters. Bodies are at most 4000 characters.",
].join(" ");

const CHILD =
  "Cross-session mail is for top-level sessions; if another session needs something from your work, end your report with a suggested mail: the target session and the gist.";

const automation = Schema.is(Schema.Struct({ id: Schema.NonEmptyString }));
const Result = Schema.Struct({ receipt: Schema.String, duplicate: Schema.Boolean });

export async function send(
  _ctx: Plugin.Context,
  file: string,
  caller: string,
  input: typeof Input.Type & { generation?: Omit<Request, "sessionID"> },
) {
  const { generation } = input;
  const box = current(file);
  if (!box || !generation) throw new Error("mail: a Park request needs its owning generation");
  return box.request({ sessionID: caller, ...generation }, input);
}

const patience = 5_000;

async function attached<T>(file: string, call: { readonly signal: AbortSignal }, save: (box: Receipts) => T) {
  const until = Date.now() + patience;
  for (;;) {
    const box = current(file);
    if (box) return save(box);
    if (Date.now() >= until) throw new Error("mail: unavailable; nothing was saved");
    await setTimeout(50, undefined, { signal: call.signal });
  }
}

type Fail = (stage: string, error: unknown) => void;
export async function install(ctx: Plugin.Context, fail: Fail, guards?: Guards, local?: Local) {
  const file = realpathSync(located(ctx.app.channel));
  const box = new Receipts(file, mailbox(file));
  let rpc: ReturnType<typeof ctx.rpc.register<typeof api>> | undefined;
  const emit = async () => (await rpc)?.events.emit("changed", {});
  const runtime = connect(ctx, box, { emit, fail, guards, local });
  try {
    rpc = ctx.rpc.register(api, {
      field: (input, context) =>
        field(file, input, context.signal).catch(() => context.error("unavailable", "mail: field unavailable", {})),
      ledger: async ({ sessionID }) => box.ledger(sessionID),
      load: runtime.load,
      parked: async () => parked(box),
      preview: ({ sessionID, receipt }, context) =>
        preview(box, sessionID, receipt).catch(() => context.error("unavailable", "mail: preview unavailable", {})),
      status: ({ rootIDs }) => status(box, rootIDs, runtime.forms),
    });
    await rpc;
    const session = ctx.session as Plugin.Context["session"] & {
      hook(name: "experimental.step", callback: typeof runtime.step): Promise<unknown>;
    };
    await session.hook("experimental.step", runtime.step);
    await Promise.all(
      (["context", "compaction", "generate"] as const).map((name) =>
        ctx.session.hook(name, async (event) => {
          try {
            if (!(await ctx.session.get({ sessionID: event.sessionID })).parentID) return;
            delete event.tools.mail;
            event.system.push({ type: "text", text: CHILD });
          } catch (error) {
            fail("child context", error);
          }
        }),
      ),
    );
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "mail",
        description,
        input: Input,
        options: { codemode: false },
        execute: async (input, context) => {
          if ("automation" in context && context.automation) throw new Error("mail: use mail_notice in an automation");
          const mail = await attached(file, context, (box) => {
            const saved = box.send(context, input);
            box.received?.(saved.to);
            return saved;
          });
          return {
            content: `Received ${mail.urgent ? "urgent " : ""}${mail.kind} mail ${mail.id} for "${mail.recipient}" (${mail.to}); ${guards ? "delivery unconfirmed" : "delivery held until decision guards are available"}.`,
            metadata: mail,
          };
        },
      });
      editor.add({
        name: "mail_notice",
        description: [
          "Code automations only. Save one notice per run for the owning session's next step without waking it.",
          "Set work: true only to request actual work. It can wake an eligible idle owner once, not bypass a decision or Park. No reply, approval, Park proof or release.",
          "The first receipt wins, including text and work. On duplicate: true, return without new state so the next run can derive any missing lines again. Do not replace the notice.",
        ].join(" "),
        input: Notice,
        output: Result,
        options: { namespace: "opencode", codemode: true },
        execute: async (input, context) => {
          const run = "automation" in context && context.automation;
          if (!automation(run)) throw new Error("mail_notice: only an automation may call this tool");
          const { sessionID, messageID } = context;
          const output = await attached(file, context, (box) => {
            const saved = box.notice({ sessionID, messageID, automation: run }, input);
            if (!saved.duplicate) box.received?.(sessionID, !!input.work);
            return saved;
          });
          return { output, content: JSON.stringify(output) };
        },
      });
    });
    return runtime.close;
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

export default Plugin.define({
  id: "mail",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("mail: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const fail: Fail = (stage, error) =>
      log(Effect.logError(`mail: ${stage} failed`, { error: error instanceof Error ? error.name : "unknown" }));
    return install(ctx, fail, decisions(ctx));
  },
});
