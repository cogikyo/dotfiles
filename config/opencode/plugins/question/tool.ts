import type { Rpc } from "@opencode/schema/rpc";
import { Effect, Schema } from "effect";
import { confirmed, type Claim } from "./confirm.ts";
import { reading } from "./reading.ts";
import { answer, close, order, previewLost, previewRow, reopen } from "./ledger.ts";
import { api, Ask, caps, Choices, Prose, QuestionID, Read, readLabel, refusals, Row, State, Text } from "./rpc.ts";
import { DAY, type Call, type Service, type Settled, type Viewed } from "./service.ts";
import { BadImage, images, uploaded, type Upload } from "./store.ts";

const maxContext = 650;
const maxParagraph = 260;
const maxProseTotal = 240;
const bulletLine = /^\s*(?:[-*]|\d+\.)\s/u;
const readMark = new RegExp(
  String.raw`(?:^|\n)\[${readLabel}\]\(https://lab\.cogikyo\.com/sessions/html/[0-9a-f]{64}\)\s*$`,
  "u",
);

function stripLinks(text: string) {
  return text
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/gu, "")
    .replace(/\[([^\]\n]*)\]\(https?:\/\/[^)\n]*\)/gu, "$1")
    .replace(/https?:\/\/\S+/gu, "");
}

function longestProseRun(blocks: readonly string[]) {
  let longest = 0;
  for (const block of blocks) {
    let run: string[] = [];
    const flush = () => {
      if (!run.length) return;
      longest = Math.max(longest, Array.from(stripLinks(run.join("\n")).trim()).length);
      run = [];
    };
    for (const row of block.split("\n")) {
      if (bulletLine.test(row)) flush();
      else run.push(row);
    }
    flush();
  }
  return longest;
}

function hasBold(text: string) {
  let found = false;
  Bun.markdown.render(
    text,
    {
      code: () => "",
      codespan: () => "",
      strong: () => {
        found = true;
        return "";
      },
    },
    { noHtmlBlocks: true, noHtmlSpans: true, tables: false, tasklists: false, strikethrough: true, autolinks: false },
  );
  return found;
}

function validateContext(header: string, context: string) {
  const normalized = context.replace(/\r\n/gu, "\n").replace(readMark, "");
  const size = Array.from(
    stripLinks(normalized)
      .replace(/\n{3,}/gu, "\n\n")
      .trim(),
  ).length;
  const rawBlocks = normalized.split(/\n[ \t]*\n+/u).filter((block) => block.trim() !== "");
  const blocks = rawBlocks
    .map((raw) => ({
      text: stripLinks(raw).trim(),
      bullet: raw.split("\n").some((row) => bulletLine.test(row)),
    }))
    .filter((block) => block.text !== "" || block.bullet);
  const hasBullet = blocks.some((block) => block.bullet);
  const prose = blocks.filter((block) => !block.bullet);
  const longest = longestProseRun(rawBlocks);
  const problems: string[] = [];
  if (size > maxContext) problems.push(`\`context\` has ${size} non-URL characters (limit ${maxContext})`);
  if (longest > maxParagraph) problems.push(`\`context\` has a ${longest}-character paragraph (limit ${maxParagraph})`);
  if (prose.length >= 3 && !hasBullet && size > maxProseTotal)
    problems.push(`\`context\` has ${prose.length} prose paragraphs without a list`);
  if (hasBold(context)) problems.push("`context` uses `**bold**`, which renders as raw asterisks in Details");
  if (problems.length)
    throw new Error(
      `questions: ${problems.join("; ")} (on "${header}"). Keep Details <=${maxContext} non-URL chars, break prose walls into short plain \`- Label: point\` lines, and omit \`**bold**\`.`,
    );
}

export const Input = Schema.Struct({
  ask: Schema.optionalKey(
    Schema.Array(Ask)
      .check(Schema.isMinLength(1), Schema.isMaxLength(caps.asks))
      .annotate({
        description: `Open 1 to ${caps.asks} independent cards. Use a short sidebar header (≤${caps.header}). Lead text (≤${caps.text}) with one short, self-contained question in plain language about the desired outcome. Don't ask Cullyn to diagnose the cause. Text and labels alone must show the target, scope, consequences and material risk days later. In options (≤${caps.options}; required for approval and check), give each real outcome a short, distinct action label. For yes/no decisions without read, include a choice to decline or keep what's there. Hide leaves the card open. Dismiss closes it without answering or approving. Details shows context (≤${maxContext} non-URL chars; short plain \`- Label: point\` lines, no prose walls or \`**bold**\`) for a brief reason, evidence and where to review it, and description for trade-offs. Optional: multiple, wait (set true up front for a required answer), approval (set true for Cullyn alone to decide), check (ready or verdict for an attended live check; implies wait and approval), reraises (the qst_ ID this one asks again), unpark (the choice that restarts a parked session, and that session's ID), read (a write-up with at most one next step and no multiple).`,
      }),
  ),
  answer: Schema.optionalKey(
    Schema.Struct({
      id: QuestionID,
      choices: Schema.optionalKey(Choices),
      text: Schema.optionalKey(Text(caps.answer)),
    }).annotate({ description: "Answer another session's ordinary card by ID with listed choices or text." }),
  ),
  close: Schema.optionalKey(
    Schema.Struct({
      id: QuestionID,
      why: Prose(caps.why),
    }).annotate({ description: "Close a question this session or a descendant asked, once it needs no answer." }),
  ),
  list: Schema.optionalKey(
    Schema.Literals(["tree", "mine", "all"]).annotate({
      description: "tree: this session tree; mine: asked by this session; all: every tree.",
    }),
  ),
  read: Schema.optionalKey(QuestionID.annotate({ description: "Show one question in full, with answer images." })),
  keep: Schema.optionalKey(
    Read.annotate({
      message:
        "`keep` needs `link` from cogictl preview, `page` (absolute HTML path) and `words` (absolute Markdown path)",
      description:
        "Top-level Collab only. Offer a write-up in chat without a card or approval. Use the same fields as a card's `read`. Call alone before the separate workflow proposal. Don't repeat the link. If the save fails, report it.",
    }),
  ),
});
type Input = typeof Input.Type;

export const description = [
  "Use `questions` for ordinary asks instead of the legacy `question` form. A question for Cullyn is a card or it isn't asked: decide small things yourself and say so. Only a reply to a message he just sent may ask back in chat, when no work waits on the answer.",
  "Push, deploy, post or purchase approval belongs to `publish` alone, never `question` or `questions`. Keep `done`, `run` and Park separate.",
  "`ask` returns IDs at once. Continue independent work. A required wait permits idle immediately once blocked. Optional applies only during active work. All open cards show Blocking after 15 quiet seconds in the asker's subtree. Answers arrive as notices; do not poll.",
  "Set `approval: true` for Cullyn's approval or required review, including scope and permission decisions without a dedicated tool. Approvals and live checks need selectable `options`. Chat never grants card approval.",
  "To ask whether to restart a parked session outside your own tree, add `unpark: { choice, session }` to an approval card. Cullyn's pick of `choice` releases that park, so never clear it yourself.",
  "For a write-up, `read: { link, page, words }` takes the link `cogictl preview` printed and the absolute paths of the HTML sent and its Markdown. Add `work: true` inside `read` for LeadPier or Trend outside their folders. Only Cullyn answers. Wait for his reply before starting new work. Omit `multiple` and offer at most one clear next step in `options` (required for approval or a live check).",
  "Parents see their children's asks and may answer ordinary ones. First answer wins. Never answer your own card or an approval. A session's answer approves nothing.",
  "Check chat first. Close your own or a descendant's card with a reason when a clear ordinary reply or other change makes it unnecessary. If still blocked, use the same open card. Respect refusals and deferrals.",
  "`list` shows open questions and those settled in the last day; `read` shows one in full with its answer images.",
].join(" ");

const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
};

function who(row: Row, self: string) {
  const { settled } = row;
  if (!settled) return "";
  if (settled.by === "user") return `Cullyn (${settled.via === "phone" ? "phone" : "desk"})`;
  return settled.by === self ? "you" : settled.by;
}

function marks(row: Row) {
  return [
    row.blocking && "blocking",
    row.approval && "Cullyn only",
    row.secret && "secret card, entered in Lab",
    row.check && `live check ${row.check}`,
    row.reraises && `re-raises ${row.reraises}`,
  ].filter((item): item is string => Boolean(item));
}

export function line(row: Row, self: string) {
  const state = row.state === "open" ? "open" : `${row.state} by ${who(row, self)} ${ago(row.settled?.at ?? row.at)}`;
  const asker = row.asker === self ? "you" : `"${row.title}" (${row.asker})`;
  const replied = [...(row.settled?.choices ?? []), ...(row.settled?.text ? [row.settled.text] : [])].join("; ");
  return [
    `${row.id} · ${[state, ...marks(row)].join(", ")} · asked by ${asker} · "${row.header}": ${row.text}`,
    ...(replied ? [`  Answer: ${replied}`] : []),
    ...(row.settled?.why ? [`  Why: ${row.settled.why}`] : []),
  ].join("\n");
}

const gone = (id: string) =>
  new Error(`questions: ${id} is gone: it was never asked, or its session is closed, archived or deleted`);

function outcome(result: Settled, id: string, done: string) {
  if ("gone" in result) throw gone(id);
  if (!("refuse" in result)) return done;
  if (result.refuse.type !== "lost") throw new Error(`questions: ${result.refuse.message}`);
  const { data } = result.refuse;
  const by = data.by === "user" ? `Cullyn (${data.via === "phone" ? "phone" : "desk"})` : data.by;
  const said = [...(data.choices ?? []), ...(data.text ? [data.text] : []), ...(data.why ? [data.why] : [])].join("; ");
  return `${id} was already ${data.state} by ${by} ${ago(data.at)}${said ? `: ${said}` : ""}; nothing changed.`;
}

function validateAsks(asks: NonNullable<Input["ask"]>) {
  const missingOptions = asks.filter((item) => (item.approval || item.check !== undefined) && !item.options?.length);
  if (missingOptions.length) {
    const headers = missingOptions.map((item) => `"${item.header}"`).join(", ");
    throw new Error(
      `questions: approval and live-check questions require at least one selectable option in \`options\` (exactly one with \`read\`; missing on ${headers}); neither desktop nor phone submits free-text chat as approval. Label each choice with what happens next and retry.`,
    );
  }
  for (const item of asks) validateContext(item.header, item.context);
}

function validateUnparks(asks: NonNullable<Input["ask"]>) {
  for (const { header, unpark, approval, multiple, options = [] } of asks) {
    if (!unpark) continue;
    if (!approval || multiple)
      throw new Error(`questions: \`unpark\` needs \`approval: true\` without \`multiple\` (on "${header}")`);
    if (!options.some(({ label }) => label === unpark.choice))
      throw new Error(
        `questions: \`unpark.choice\` must be exactly one of the option labels on "${header}": ${options.map(({ label }) => `"${label}"`).join(", ")}`,
      );
  }
}

export function tool(core: Service) {
  const root = async (sessionID: string) => (await core.lineage(sessionID)).at(-1) ?? sessionID;

  const visible = async (id: string, caller: string): Promise<Viewed> => {
    const question = await core.book.load(id);
    const [found] = question ? await core.view([question]) : [];
    if (!found || (found.refusals && found.question.root !== (await root(caller)))) throw gone(id);
    return found;
  };

  const ask = async (asks: NonNullable<Input["ask"]>, call: Call) => {
    validateAsks(asks);
    validateUnparks(asks);
    const pages = asks.filter(({ read }) => read).length;
    if (pages > 1) throw new Error("questions: ask one `read` card at a time");
    const earlier = pages ? await core.unread(call.sessionID) : [];
    const made = await core.ask(asks.map(reading), call);
    const self = { by: call.sessionID, ancestor: false };
    await Promise.all(
      earlier.map(({ id }) => core.settle(id, (current) => close(current, self, "Replaced by a newer page."))),
    );
    const parent = made[0]?.parent;
    return [
      `Asked ${made.map((question) => `${question.id} ("${question.header}")`).join(", ")}.`,
      pages
        ? "Wait for Cullyn's reply before starting new work. Answers arrive as notices."
        : "Continue independent work. Stop when blocked. Answers arrive as notices.",
      ...(parent ? [`Your parent ${parent} sees them now.`] : []),
    ].join(" ");
  };

  const rows = async (scope: "tree" | "mine" | "all", caller: string) => {
    const top = await root(caller);
    const listed = await core.listed(
      (question) => scope === "all" || (scope === "mine" ? question.asker === caller : question.root === top),
      Date.now() - DAY,
    );
    return listed.filter((item) => !item.refusals || item.question.root === top);
  };

  const read = async (id: string, caller: string) => {
    const { question, row } = await visible(id, caller);
    const text = [line(row, caller), `  Context: ${row.context}`];
    if (row.options.length) text.push(`  Options: ${row.options.map(({ label }) => label).join("; ")}`);
    const files = await images(question.id, question.settled?.images ?? []);
    return [
      { type: "text" as const, text: text.join("\n") },
      ...files.map((file) => ({
        type: "file" as const,
        uri: `data:${file.mime};base64,${Buffer.from(file.bytes).toString("base64")}`,
        mime: file.mime,
      })),
    ];
  };

  const run = async (input: Input, call: Call) => {
    const caller = call.sessionID;
    const ops = (["ask", "answer", "close", "list", "read", "keep"] as const).filter((key) => input[key] !== undefined);
    if (ops.length !== 1)
      throw new Error(
        "questions: pass exactly one of ask, answer, close, list, read or keep. Ask Cullyn with an `ask` card, or decide it yourself and say so in one line.",
      );
    if (input.keep) {
      await core.keepPage(input.keep, call);
      return "Write-up saved on costello. No question or approval. Propose the plan separately without repeating the link.";
    }
    if (input.ask) return ask(input.ask, call);
    if (input.answer) {
      const given = input.answer;
      await visible(given.id, caller);
      const result = await core.settle(given.id, (question) =>
        answer(question, { by: caller, ancestor: false }, given),
      );
      return outcome(
        result,
        given.id,
        `Answered ${given.id} as this session; the asker is told it is not Cullyn's words.`,
      );
    }
    if (input.close) {
      const { id, why } = input.close;
      const { question } = await visible(id, caller);
      if (question.read && question.asker === caller && question.state === "open" && !core.spoke(question))
        throw new Error(
          `questions: ${id} waits for Cullyn to read its page, so leave it open until he answers or replies`,
        );
      const ancestor = (await core.lineage(question.asker)).slice(1).includes(caller);
      const result = await core.settle(id, (current) => close(current, { by: caller, ancestor }, why));
      return outcome(result, id, `Closed ${id}.`);
    }
    if (input.read) return read(input.read, caller);
    const found = await rows(input.list ?? "tree", caller);
    if (!found.length) return "No open questions, and none settled in the last day.";
    return order(found.map(({ row }) => row))
      .map((item) => line(item, caller))
      .join("\n");
  };

  return { name: "questions", description, input: Input, options: { codemode: false }, run };
}

const Since = Schema.Union([Schema.Number, Schema.String]);

export const ListInput = Schema.Struct({
  root: Schema.optionalKey(Schema.String.annotate({ description: "Only this tree's questions." })),
  session: Schema.optionalKey(Schema.String.annotate({ description: "Only questions this session asked." })),
  since: Schema.optionalKey(
    Since.annotate({ description: "Also rows settled at or after this time: epoch ms or ISO 8601." }),
  ),
  state: Schema.optionalKey(
    State.annotate({ description: "Only rows in this state; answered or closed reads every kept row." }),
  ),
});

export const ListOutput = Schema.Struct({ rows: Schema.Array(Row), omitted: Schema.Int, hidden: Schema.Int });

export const listDescription = [
  "Read the question ledger: open questions with state, effective wait, blocking, approval, live-check kind and re-raises, plus settled rows when `since` or `state` asks for them.",
  "Open cards report wait when required or idle and blocking after 15 quiet seconds in the asker's subtree.",
  "`settled.by` says who answered or closed a row: `user` (Cullyn, with `via`), the asker, or another session.",
  "Rows in other sessions' REFUSALS trees are counted in `hidden`. Read-only.",
].join(" ");

export function listing(core: Service) {
  return async (input: typeof ListInput.Type, caller: string) => {
    const since =
      typeof input.since === "string"
        ? Date.parse(input.since)
        : (input.since ?? (input.state && input.state !== "open" ? 0 : undefined));
    if (Number.isNaN(since)) throw new Error("question_list: since must be epoch ms or ISO 8601");
    if (input.root && input.session) throw new Error("question_list: pass root or session, not both");
    const top = (await core.lineage(caller)).at(-1);
    const listed = await core.listed(
      (question) =>
        input.root ? question.root === input.root : input.session ? question.asker === input.session : true,
      since,
    );
    const shown = listed.filter(
      (item) => (!item.refusals || item.question.root === top) && (!input.state || item.row.state === input.state),
    );
    const hidden = listed.filter((item) => item.refusals && item.question.root !== top).length;
    return { rows: order(shown.map(({ row }) => row)), omitted: 0, hidden };
  };
}

type Methods = typeof api.methods;
type Handler<K extends keyof Methods> = (
  input: Rpc.Output<Methods[K]["input"]>,
  context: { readonly error: Rpc.ErrorFactory<Methods[K]> },
) => Effect.Effect<Rpc.HandlerOutput<Methods[K]["output"]>, Rpc.HandlerError<Methods[K]>>;

const upload = (uris: readonly string[]): Promise<Upload[] | BadImage> =>
  uploaded(uris).catch((error: unknown) => {
    if (error instanceof BadImage) return error;
    throw error;
  });

const unsent = (input: Claim) =>
  Effect.tryPromise(() => confirmed(input)).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("question: answer not confirmed", { ref: input.ref, error: String(error) }),
    ),
    Effect.orElseSucceed(() => false),
    Effect.map((sent) => !sent),
  );

export function rpcHandlers(core: Service): {
  readonly list: Handler<"list">;
  readonly answer: Handler<"answer">;
  readonly close: Handler<"close">;
  readonly run: Handler<"run">;
  readonly abandon: Handler<"abandon">;
  readonly quota: Handler<"quota">;
  readonly reopen: Handler<"reopen">;
} {
  return {
    list: (input, context) =>
      input.root && input.session
        ? Effect.fail(context.error("bad_scope", refusals.bad_scope, { reason: refusals.bad_scope }))
        : Effect.promise(() => core.list(input)),
    answer: (input, context) =>
      Effect.gen(function* () {
        if (yield* unsent(input))
          return yield* Effect.fail(
            context.error("unconfirmed", refusals.unconfirmed, { reason: refusals.unconfirmed }),
          );
        const missing = () => context.error("gone", refusals.gone, { id: input.id });
        const loaded = yield* Effect.promise(() => core.book.load(input.id));
        if (!loaded || loaded.asker !== input.session) return yield* Effect.fail(missing());
        const live = yield* Effect.promise(() => core.view([loaded]));
        if (!live.length) return yield* Effect.fail(missing());
        const files = yield* Effect.promise(() => upload((input.images ?? []).map(({ uri }) => uri)));
        if (files instanceof BadImage)
          return yield* Effect.fail(context.error("bad_image", refusals.bad_image, { reason: refusals.bad_image }));
        const given = { choices: input.choices, text: input.text, images: files };
        const actor = { by: "user", via: input.via, at: input.at } as const;
        const result = yield* Effect.promise(() =>
          core.settle(input.id, (question) => answer(question, actor, given, input.ref), {
            asker: input.session,
            images: files,
          }),
        );
        if ("next" in result) return { question: previewRow(result.row) };
        if ("gone" in result) return yield* Effect.fail(missing());
        if (result.refuse.type === "lost")
          return yield* Effect.fail(context.error("lost", refusals.lost, previewLost(result.refuse.data)));
        if (result.refuse.type === "stale")
          return yield* Effect.fail(context.error("stale", refusals.stale, { reason: refusals.stale }));
        return yield* Effect.fail(
          context.error("bad_answer", result.refuse.message, { reason: result.refuse.message }),
        );
      }),
    close: (input, context) =>
      Effect.gen(function* () {
        if (yield* unsent(input))
          return yield* Effect.fail(
            context.error("unconfirmed", refusals.unconfirmed, { reason: refusals.unconfirmed }),
          );
        const actor = { by: "user", via: input.via, at: input.at } as const;
        const result = yield* Effect.promise(() =>
          core.settle(input.id, (question) => close(question, actor, input.why, input.ref), { asker: input.session }),
        );
        if ("next" in result) return { question: previewRow(result.row) };
        if ("refuse" in result && result.refuse.type === "lost")
          return yield* Effect.fail(context.error("lost", refusals.lost, previewLost(result.refuse.data)));
        if ("refuse" in result && result.refuse.type === "stale")
          return yield* Effect.fail(context.error("stale", refusals.stale, { reason: refusals.stale }));
        if ("refuse" in result && result.refuse.type === "bad_answer")
          return yield* Effect.fail(
            context.error("bad_answer", result.refuse.message, { reason: result.refuse.message }),
          );
        return yield* Effect.fail(context.error("gone", refusals.gone, { id: input.id }));
      }),
    run: ({ id }) => Effect.promise(() => core.run(id)),
    abandon: ({ root, why }) => Effect.promise(() => core.abandon(root, why)).pipe(Effect.as({})),
    quota: ({ sessionID, id }) => Effect.promise(() => core.quota(sessionID, id)),
    reopen: (input, context) =>
      Effect.gen(function* () {
        if (yield* unsent(input))
          return yield* Effect.fail(
            context.error("unconfirmed", refusals.unconfirmed, { reason: refusals.unconfirmed }),
          );
        const result = yield* Effect.promise(() => core.settle(input.id, reopen, { asker: input.session }));
        if ("next" in result) return { question: previewRow(result.row) };
        if ("gone" in result) return yield* Effect.fail(context.error("gone", refusals.gone, { id: input.id }));
        const found = yield* Effect.promise(() => core.book.load(input.id));
        return yield* Effect.fail(
          context.error("not_reopenable", refusals.not_reopenable, {
            state: found?.state ?? "answered",
            by: found?.settled?.by ?? "",
          }),
        );
      }),
  };
}
