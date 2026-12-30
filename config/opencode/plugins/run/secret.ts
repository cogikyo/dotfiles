import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schema } from "effect";
import { mint } from "../question/ledger.ts";
import { caps, Line } from "../question/rpc.ts";
import type { Service } from "../question/service.ts";
import { inventory } from "../sessions/inventory.ts";
import { enterIt, open, withdraw } from "./runner.ts";
import { label } from "./text.ts";

const cogictl = "/usr/local/bin/cogictl";
const patience = 40_000;

const Input = Schema.Struct({
  receiver: Schema.String.check(
    Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,63}$/u, { expected: "a receiver name from cogictl's list" }),
  ).annotate({ description: "The secret's name on cogictl's list, such as cloudflare-token." }),
  reason: Line(caps.text).annotate({
    description: "One line in plain words on why it's needed now. Cullyn reads it as your words.",
  }),
});

const description = [
  "Ask Cullyn for a secret only he can supply, such as a token, key or password. He pastes it on a card in Lab, and it goes straight to `cogictl`, which checks and saves it. You never see it.",
  "First look for a way that needs nothing from him: a value already stored, one `cogictl` can generate, or access you already have.",
  "Never ask for a secret with `run`, `questions` or chat. `sudo` passwords and passkey taps still go through `run`.",
  "It returns the card's ID at once. Keep working: the result arrives as a notice that says saved, refused, not sure or dismissed, so never poll or ask twice.",
  "If the name isn't on cogictl's list, mail COGICTL to add it.",
  "Only top-level sessions can call it. A child reports the need to its parent.",
].join(" ");

const Offer = Schema.fromJsonString(Schema.Struct({ receiver: Schema.String, what: Line(caps.header) }));
const Refused = Schema.fromJsonString(Schema.Struct({ refused: Line(caps.text) }));

const unseen =
  "Lab doesn't show this session, so Cullyn couldn't answer a card from it. Nothing was asked. Tell him in chat that this step needs a secret, and never ask for the value there";
const unavailable = "this tool isn't available, because cogictl can't offer secrets right now. Nothing was asked";

async function offer(receiver: string) {
  if (!existsSync(cogictl)) throw new Error(unavailable);
  const proc = Bun.spawn([cogictl, "secret", "offer", receiver, "--json"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: patience,
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) {
    const no = Schema.decodeUnknownOption(Refused)(out);
    throw new Error(Option.isSome(no) ? no.value.refused : unavailable);
  }
  const found = Schema.decodeUnknownOption(Offer)(out);
  if (Option.isNone(found) || found.value.receiver !== receiver) throw new Error(unavailable);
  return found.value.what;
}

const failed = (error: unknown) =>
  new Tool.Error({ message: `secret: ${error instanceof Error ? error.message : String(error)}` });

export const tool = (ctx: Plugin.Context, core: Service, adopt: (id: string) => void, file: string) => ({
  name: "secret",
  description,
  input: Input,
  options: { codemode: false, permission: "run" },
  execute: ({ receiver, reason }: typeof Input.Type, context: Tool.Context) =>
    Effect.gen(function* () {
      const session = yield* ctx.session.get({ sessionID: context.sessionID }).pipe(Effect.orDie);
      if (session.parentID)
        return yield* failed("only top-level sessions can call it; report the need to your parent as a blocker");
      const shown = yield* Effect.try({ try: () => !inventory(file).hidden.has(session.id), catch: failed });
      if (!shown) return yield* failed(unseen);
      yield* ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: "run",
        resources: [`cogictl secret receive ${receiver}`],
        source: { type: "tool", messageID: context.messageID, id: context.id },
      });
      const what = yield* Effect.tryPromise({ try: () => offer(receiver), catch: failed });
      const id = mint();
      const start = async () => {
        const { mode, digest } = await open({
          run: id,
          session_id: context.sessionID,
          title: label(session.title),
          commands: [],
          secret: receiver,
          reason,
          cwd: homedir(),
          shell: "/bin/sh",
          path: process.env.PATH ?? "/usr/local/bin:/usr/bin",
        });
        if (mode === "secret") return { secret: true, digest } as const;
        await withdraw(id);
        throw new Error(unavailable);
      };
      const card = {
        header: what,
        text: what,
        context: reason,
        options: [{ label: enterIt }],
        wait: true,
        approval: true,
      };
      yield* Effect.tryPromise({ try: () => core.ask([card], context, { id, start }), catch: failed });
      adopt(id);
      return {
        content: `Asked ${id}. Keep working; whether it was saved arrives as a notice.`,
        metadata: { secret: id },
      };
    }),
});
