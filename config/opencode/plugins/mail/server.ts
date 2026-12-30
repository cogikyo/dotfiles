import { realpathSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Plugin } from "@opencode/plugin";
import { Effect, Fiber, Schema } from "effect";
import { warn } from "../commons/events.ts";
import { reminders } from "../commons/keeper.ts";
import { join } from "../commons/members.ts";
import { news } from "../commons/news.ts";
import { card } from "./admission.ts";
import { field } from "./field.ts";
import { connect, decisions, type Guards } from "./host.ts";
import { Input, Notice } from "./letter.ts";
import { Receipts, type Request, topicAddress } from "./receipts.ts";
import { api } from "./rpc.ts";
import { parked, preview, status } from "./status.ts";
import { current, located, mailbox } from "./store.ts";

const description = [
  "Send a message to the agent in another top-level session. Only open ones can send or receive mail.",
  "Pick `level` by what the target must do. urgent interrupts its turn, so it's rare. important is for anything it must act on that can wait until that turn ends. Both wake an idle target now. standard and update can each wake one once a small model's check finds that it needs the letter now. standard also keeps its scheduled wakes, such as shortly before the prompt cache expires. update is for things nobody has to act on. Waiting mail joins the start of the next turn.",
  "A parked target wakes only if a small model finds that a letter needs action before the park ends or brings a result it waits for. A parked Owner or PM gets mail as if it were idle.",
  "Open decisions hold mail, but urgent mail gets past a Workflow or Publish card and leaves it open. The receipt names any card holding the letter. A receipt confirms storage only, not delivery, reading or approval.",
  "Use ask only when your work depends on the reply. Answer each ask with replyTo set to its mail ID; a follow-up to your own mail omits it.",
  "Say in one to three sentences what the target must do or what changed, and why. Quote any decision of Cullyn's in his latest exact words, with its message or card ID and anything he said later that changes it. If there's more to find out, end with a `Look into:` line naming exact commits, files or IDs. Never send mail that only acknowledges. Settle a shared instruction before fanning it out, and only to affected owners. Close a session only after its final handoff.",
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

async function delivery(
  file: string,
  { mail, fresh, park }: ReturnType<Receipts["post"]>,
  fail: Fail,
  feedback?: Receipts["feedback"],
) {
  if (!feedback) return "delivery held until decision guards are available.";
  try {
    const held = card(file, mail.to);
    if (held?.kind && !(held.urgent && mail.level === "urgent"))
      return `held until Cullyn answers the recipient's ${held.kind} card. ${
        held.urgent ? "Urgent mail gets past this kind of card." : "Urgent mail waits too."
      }`;
    if (fresh && park && park.wake.kind !== "wait" && !mail.completed && !mail.automation) {
      const { wake } = park;
      const until = wake.kind === "time" || wake.kind === "soak" ? ` until ${new Date(wake.at).toISOString()}` : "";
      return `parked at send (${wake.kind}${until}). Delivery may follow. No release or approval; don't resend or wake.`;
    }
    if (fresh && !park) return (await feedback(mail)) ?? "delivery unconfirmed.";
  } catch (error) {
    fail("receipt", error);
  }
  return "delivery unconfirmed.";
}

export async function install(ctx: Plugin.Context, fail: Fail, guards?: Guards) {
  const file = realpathSync(located(ctx.app.channel));
  const box = new Receipts(file, mailbox(file));
  let rpc: ReturnType<typeof ctx.rpc.register<typeof api>> | undefined;
  const emit = async () => (await rpc)?.events.emit("changed", {});
  const runtime = connect(ctx, box, { emit, fail, guards });
  try {
    rpc = ctx.rpc.register(api, {
      field: (input, context) =>
        field(box, input).catch(() => context.error("unavailable", "mail: field unavailable", {})),
      ledger: async ({ sessionID }) => box.ledger(sessionID),
      load: runtime.load,
      parked: async () => parked(box),
      preview: ({ sessionID, receipt }, context) =>
        preview(box, sessionID, receipt).catch(() => context.error("unavailable", "mail: preview unavailable", {})),
      status: async ({ rootIDs }) => status(box, rootIDs),
    });
    await rpc;
    const topics = news(file, ctx.location.directory, fail);
    await ctx.session.hook("experimental.step", async (event) => {
      await runtime.step(event);
      await topics(event);
    });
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
          const here = input.topic ? await topicAddress(file, context.sessionID, input, context.signal) : undefined;
          return attached(file, context, async (owner) => {
            const sent = owner.post(context, input, here);
            const { mail } = sent;
            if (here && input.topic && sent.fresh) {
              try {
                join(file, here.space, input.topic, mail);
              } catch (error) {
                warn("topic membership", error, fail);
              }
            }
            owner.received?.(mail.to);
            return {
              content: `Received ${mail.level} ${mail.kind} mail ${mail.id} for "${mail.recipient}" (${mail.to}); ${await delivery(file, sent, fail, owner.feedback)}`,
              metadata: mail,
            };
          });
        },
      });
      editor.add({
        name: "mail_notice",
        description: [
          "Code automations only. Save one notice per run for the owning session's next turn without waking it.",
          "Set work: true only to request actual work. It can wake an eligible idle owner once, not bypass a decision or Park. A parked Owner or PM counts as idle. No reply, approval, Park proof or release.",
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
    const controller = new AbortController();
    const sweep = reminders(box, controller.signal, fail);
    return async () => {
      controller.abort();
      await sweep;
      await runtime.close();
    };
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
