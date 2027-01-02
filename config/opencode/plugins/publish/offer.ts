import { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Schema } from "effect";
import { caps, code, digest, most, picked, unseen, yes, type Bound, type Item, type Type } from "./item.ts";
import { misshapen, Post } from "./post.ts";

export const headers = { push: "Push", deploy: "Deploy", post: "Post", buy: "Buy" } satisfies Record<Type, string>;

const bytes = (text: string) => Buffer.byteLength(text);
const filled = (text: string) => text.trim() !== "" && text.isWellFormed();

export const destination = "~/dotfiles master (OpenCode plugins)";
const kinds = ["Ship", "Rocket", "Package"] as const;
export type Kind = (typeof kinds)[number];
const shape = (kind: string, details: string) => `${kind}: <name, 1–40 characters>
<one or two plain sentences on what changes for the user, one line, at most 144 characters>

Steps:
- <each automatic step, in order>

Risks:
- <each material risk; if none, replace this list with one line: Risks: none known>

Details:
${details}`;
const pushLine = "<repo path> <remote> <branch> <full commit>[ force]";
const shapes = {
  deploy: shape("<Ship, Rocket or Package>", "<exact revision, then optional background>"),
  push: shape("Ship", `${pushLine}\n<optional background>`),
  buy: `Buy: <what, 1–40 characters>
<one or two plain sentences, one line, at most 144 characters>

Price: <maximum total including tax and shipping, e.g. $11.17>
Renews: <No, or a price and how often, e.g. $20.00 every 3 months, at most 40 characters>
Pays: <account or card on file, at most 60 characters>

Details:
<exact page, cart or command, then optional background>`,
};
export const buying = `For anything that spends his money at any price, including upgrades, top-ups, metered services and trials that charge later, offer one effect alone: { type: "buy", target, body }. Only his tap on that card approves it, never chat or a plan. Lab stores the whole card, so never put a card number, key or street address anywhere on it. Use the seller as target and this exact body:\n${shapes.buy}`;
const forceRisk = (branch: string, remote: string) =>
  `Force push: replaces ${branch} on ${remote} and can drop commits there`;
export const replayStep = "If other work lands first, the same change goes on top of it";
export const guidance = `Put the environment in target (one line naming environment, destination, branch or ref). Body — Deploy: pick Ship for several changes going out together, even to production, Rocket for one change reaching production, or Package for anything else (preview, tool, library, local landing). Push: always Ship, one push per effect; its first Details line is "${pushLine}", with an absolute or ~/ path, the branch name on the remote, the 40-character lowercase approved tip, and "force" only for a force push, whose first risk is "${forceRisk("<branch>", "<remote>")}". For a non-force push to ~/cogikyo origin master, even with a later deploy or a plan Go, include this exact step: "- ${replayStep}". Omit it if a later item names the commit (first seven or more hex digits), or unless the tip shares one base with local origin/master and adds a straight line of one or more nonempty commits. Deploy and push use exactly this shape, after any required local revision preamble:\n${shape("<type>", "<exact revision or push line, then optional background>")}`;
export const instructions = `When OpenCode plugin code or a Markdown-only branch in ~/dotfiles needs approval to land, offer a local landing. If pushing too, put the push after it in the same set. Offer only when ready to land on approval. Ask separately for prerequisites, unrelated or conditional effects. Use one deploy with target "${destination}" and body starting "master BASE\\nTOPIC TIP\\n" directly before the deploy body. Use full lowercase commit IDs and a local topic branch name. BASE is the master commit the topic starts from. When master moves forward, the card stays open and Publish lands the same commits on top, so don't offer it again for that. A later non-force push of TIP to that master in the same set sends the commit that landed.`;

const revisionPrefix = /^master [a-f0-9]{40}\n[\w][\w./-]* [a-f0-9]{40}\n/u;
const leadingBlankLines = /^(?:[ \t]*\n)+/u;
const trailingBlankLines = /(?:\n[ \t]*)+$/u;

type Heading = { kind: Kind; name: string; lead: string };
type Sections = Heading & { steps: string[]; risks: string[]; details: string };
export type Push = { repo: string; remote: string; branch: string; commit: string; force: boolean };
type PushSections = Sections & { push: Push };
export type DeployBrief = { target: string; refs: string } & Sections;
export type PushBrief = { target: string; refs: string } & PushSections;

const bullets = String.raw`((?:\n- \S.*(?:\n[ \t]+\S.*)*)+)$`;
const stepList = new RegExp(`^Steps:${bullets}`, "u");
const riskList = new RegExp(`^Risks:(?: none known$|${bullets})`, "u");
const items = (list: string) => list.slice(3).split("\n- ");

export function followStep(steps: string[], required: boolean) {
  const lines = steps.filter((step) => step.startsWith(replayStep));
  if (!required) return lines.length ? "Remove the step about following master. This push must be exact." : undefined;
  if (lines.length !== 1 || lines[0] !== replayStep) return `List this once under "Steps:": "- ${replayStep}".`;
}

const headings = {
  deploy: {
    missing:
      'The deploy type is missing. Start with "Ship: <name>", "Rocket: <name>" or "Package: <name>", directly after any local revision lines.',
    wrong: (label: string) =>
      `"${label}:" is not a deploy type. Use "Ship:", "Rocket:" or "Package:" in that exact case.`,
  },
  push: {
    missing: 'The push type is missing. Start with "Ship: <name>".',
    wrong: (label: string) =>
      `"${label}:" cannot start a push. Use "Ship:" in that exact case; Rocket and Package describe deploys, and a push only moves commits to a branch.`,
  },
};

function heading(type: keyof typeof headings, [title, ...context]: string[]): Heading | string {
  const [, label, rest] = /^(\p{L}+):(.*)$/su.exec(title) ?? [];
  if (!label) return headings[type].missing;
  const kind = kinds.find((item) => item === label && (type === "deploy" || item === "Ship"));
  const name = /^ (?!.*\t)(\S(?:.{0,38}\S)?)$/u.exec(rest)?.[1];
  const lead = context.join(" ");
  const size = Array.from(lead).length;
  const problems: string[] = [];
  if (!kind) problems.push(headings[type].wrong(label));
  if (!name)
    problems.push(
      `The name after "${label}:" is missing or malformed. Give one space, then 1–40 characters without tabs or outer spaces; it has ${Array.from(rest.trim()).length}.`,
    );
  if (!lead.trim())
    problems.push("The context is missing. Put one or two plain sentences on the line directly under the name.");
  else if (context.length > 1 || size > 144)
    problems.push(
      `The context has ${size} characters${context.length > 1 ? ` across ${context.length} lines` : ""}; the limit is 144 on one line. Put a blank line after it and move the rest to Details.`,
    );
  return kind && name && problems.length === 0 ? { kind, name, lead: lead.trimEnd() } : problems.join(" ");
}

function sections(type: keyof typeof headings, text: string): Sections | string {
  const [head, second = "", third = "", ...rest] = text.split("\n\n");
  const top = heading(type, head.split("\n"));
  if (typeof top === "string") return top;
  const steps = stepList.exec(second);
  if (!steps)
    return '"Steps:" is missing or malformed. Put it after the context and one blank line, start each item with "- ", indent wrapped lines and leave no blank lines between items.';
  const risks = riskList.exec(third);
  if (!risks)
    return '"Risks:" is missing or malformed. Put it after the steps and one blank line, as "- " items like the steps, or as the single line "Risks: none known".';
  const details = /^Details:\n(?=\s*\S)([\s\S]+)$/u.exec(rest.join("\n\n"));
  if (!details)
    return '"Details:" is missing or malformed. Put it on its own line after the risks and one blank line, with the exact revision or push line under it.';
  return {
    ...top,
    steps: items(steps[1]),
    risks: risks[1] ? items(risks[1]) : [],
    details: details[1].replace(leadingBlankLines, "").replace(trailingBlankLines, ""),
  };
}

function pushed(line: string): Push | string {
  const start = `The first Details line must be "${pushLine}".`;
  const fields = line.split(" ");
  if (fields.some((field) => !field || /\s/u.test(field)))
    return `${start} Put exactly one space between fields and no other whitespace on the line.`;
  const [repo, remote, branch, commit = fields[fields.length - 1], force] = fields;
  const problems: string[] = [];
  if (fields.length < 4 || fields.length > 5)
    problems.push(
      `It has ${fields.length} field${fields.length === 1 ? "" : "s"}; give the four in that order, and only "force" may follow them.`,
    );
  else if (force !== undefined && force !== "force")
    problems.push(`${JSON.stringify(force)} cannot follow the commit; only "force" can, in lowercase.`);
  if (!/^~?\//u.test(repo)) problems.push(`${JSON.stringify(repo)} is not a repo path; start it with "/" or "~/".`);
  if (!/^[a-f0-9]{40}$/u.test(commit))
    problems.push(`${JSON.stringify(commit)} is not a full commit; give all 40 characters in lowercase hex.`);
  return problems.length === 0
    ? { repo, remote, branch, commit, force: force === "force" }
    : [start, ...problems].join(" ");
}

function pushSections(text: string): PushSections | string {
  const parsed = sections("push", text);
  if (typeof parsed === "string") return parsed;
  const push = pushed(parsed.details.split("\n", 1)[0]);
  if (typeof push === "string") return push;
  const risk = forceRisk(push.branch, push.remote);
  if (push.force && parsed.risks[0] !== risk) return `A force push must list this first under "Risks:": "- ${risk}".`;
  return { ...parsed, push };
}

function split(target: string, body: string) {
  const refs = target === destination ? (revisionPrefix.exec(body)?.[0] ?? "") : "";
  return { refs: refs.trimEnd(), text: body.slice(refs.length) };
}

export function deployBrief(target: string, body: string): DeployBrief | undefined {
  const { refs, text } = split(target, body);
  const parsed = sections("deploy", text);
  return typeof parsed === "string" ? undefined : { target, refs, ...parsed };
}

export function pushBrief(target: string, body: string): PushBrief | undefined {
  const parsed = pushSections(body);
  return typeof parsed === "string" ? undefined : { target, refs: "", ...parsed };
}

const money = /^[A-Z]{0,3}\p{Sc}(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2}$/u;
const cardNumber = /(?:\d[ .-]?){12}/u;

function buyLine(line: string, prefix: string, limit = Infinity) {
  if (!line?.startsWith(prefix)) return;
  const text = line.slice(prefix.length);
  if (text && text.trim() === text && !text.includes("\t") && Array.from(text).length <= limit) return text;
}

function validRenewal(text: string) {
  if (text === "No") return true;
  const match = /^(\S+) (a|every)(?: ([1-9]\d*))? (?:minute|hour|day|week|fortnight|month|quarter|year)(s?)$/u.exec(
    text,
  );
  if (!match) return false;
  const [, amount, frequency, count, plural] = match;
  if (count && frequency !== "every") return false;
  return money.test(amount) && plural === (Number(count) > 1 ? "s" : "");
}

export function buyBrief(body: string) {
  const [title, context, blank, cost, renewal, payment, gap, header, ...details] = body.split("\n");
  const what = buyLine(title, "Buy: ", 40);
  if (!what) return 'Start with "Buy: " and the item name in 1–40 characters.';
  const lead = buyLine(context, "", 144);
  if (!lead || blank !== "")
    return "Give one or two sentences on one line of at most 144 characters under the item, then a blank line.";
  const price = buyLine(cost, "Price: ");
  if (!price || !money.test(price)) return 'Give "Price:" as the full total with a currency symbol and two decimals.';
  const renews = buyLine(renewal, "Renews: ", 40);
  if (!renews || !validRenewal(renews))
    return 'Give "Renews:" as "No", "$11.17 a year" or "$20.00 every 3 months" in at most 40 characters.';
  const pays = buyLine(payment, "Pays: ", 60);
  if (!pays || cardNumber.test(pays))
    return 'Give "Pays:" as the account or card on file in 1–60 characters, without a card number.';
  if (gap !== "" || header !== "Details:" || !details[0]?.trim())
    return 'After one blank line, put "Details:" on its own line with the exact page, cart or command directly below.';
  return { name: what, lead, price, renews, pays, details: details.join("\n") };
}

export function cardOnly({ kind, target, body }: Pick<Item, "kind" | "target" | "body">) {
  if (kind === "post" || kind === "buy") return kind;
  return kind === "push" && pushBrief(target, body)?.push.force !== false ? "force push" : undefined;
}

export const ordinary = (set: readonly Item[]) => set.length > 0 && set.every((item) => !item.ask && !cardOnly(item));

function revision(body: string) {
  const match = /^master ([a-f0-9]{40})\n([\w][\w./-]*) ([a-f0-9]{40})\n([\s\S]+)$/u.exec(body);
  if (!match) return;
  const [, base, branch, tip, details] = match;
  if (
    base === tip ||
    branch === "master" ||
    /(?:\.\.|\/\.|\/\/|[./]$|\.lock(?:\/|$))/u.test(branch) ||
    !filled(details)
  )
    return;
  return { base, branch, tip };
}

const local = (effect: Effect) => effect.type === "deploy" && effect.target.trim() === destination;

function invisible(text: string) {
  const match = unseen.exec(text);
  if (match) return `Remove the invisible character ${code(match[0])}.`;
}

const Target = Schema.String.annotate({
  description: "One line naming the seller, environment, destination, branch or ref.",
}).check(
  Schema.makeFilter(
    (text: string) =>
      (filled(text) && !/\p{Cc}/u.test(text) && bytes(text) <= caps.target) ||
      "Give the target as one nonblank line of at most 200 bytes.",
  ),
);

const Body = Schema.String.annotate({ description: "Exactly what the user approves." }).check(
  Schema.makeFilter(
    (text: string) =>
      (filled(text) && !/(?![\n\t])\p{Cc}/u.test(text) && bytes(text) <= caps.body) ||
      "Give a nonblank body of at most 16 KiB without control characters other than newlines and tabs.",
  ),
);

const Action = Schema.Struct({ type: Schema.Literals(["push", "deploy", "buy"]), target: Target, body: Body }).check(
  Schema.makeFilter(({ type, target, body }) => type !== "buy" || (invisible(target) ?? invisible(body) ?? true)),
  Schema.makeFilter(
    (effect) => !local(effect) || (effect.target === destination && !!revision(effect.body)) || instructions,
  ),
);

export const Effect = Schema.Union([Action, Post]);
export type Effect = typeof Effect.Type;

export const Input = Schema.Struct({
  effects: Schema.Array(Effect)
    .annotate({ description: "1–8 effects, in the order they run. Each one starts only after the last is confirmed." })
    .check(
      Schema.isMinLength(1),
      Schema.isMaxLength(most),
      Schema.makeFilter(
        (effects) =>
          effects.length === 1 ||
          !effects.some(({ type }) => type === "buy") ||
          "Offer one buy per card, with no other effects.",
      ),
      Schema.makeFilter((effects) => effects.filter(local).length <= 1 || instructions),
    ),
});
export type Input = typeof Input.Type;

export const Report = Schema.Struct({
  item: Schema.String.check(Schema.isPattern(/^i[1-8]$/)).annotate({ description: "The deploy or buy ID in the set." }),
  outcome: Schema.Literals(["done", "failed", "unknown"]),
  note: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).annotate({
    description:
      "One line of evidence, such as the revision now serving or the order number. Never include a card number.",
  }),
}).annotate({ description: "Result of the approved deploy or buy. Pass it alone, without effects." });
export type Report = typeof Report.Type;

export const Rebase = Schema.Struct({
  item: Schema.String.check(Schema.isPattern(/^i[1-8]$/u)),
  tip: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  summary: Schema.String.check(
    Schema.isMaxLength(300),
    Schema.makeFilter((text) => (filled(text) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) || "Give one nonblank line."),
  ),
}).annotate({ description: "For a paused replay only. Give the rebased commit and explain the mechanical changes." });
export type Rebase = typeof Rebase.Type;

const problems = (effects: readonly Effect[]) =>
  effects.flatMap((effect, index) => {
    if (effect.type === "post") {
      const issue = misshapen(effect);
      return issue ? [{ path: ["effects", index], issue }] : [];
    }
    const { type, target, body } = effect;
    const problem =
      type === "buy"
        ? buyBrief(body)
        : type === "push"
          ? pushSections(body)
          : sections("deploy", split(target, body).text);
    return typeof problem === "string"
      ? [{ path: ["effects", index, "body"], issue: `${problem} A ${type} body has this shape:\n${shapes[type]}` }]
      : [];
  });

export const Call = Schema.Struct({
  effects: Schema.optionalKey(Input.fields.effects),
  yes: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      "Only for a clear, unconditional yes to every ordinary push and deploy on the open card. Pass the whole newest user message verbatim, alone, in that turn. Never use a substring.",
  }),
  report: Schema.optionalKey(Report),
  rebase: Schema.optionalKey(Rebase),
  withdraw: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "Take back an unanswered card or abandon a paused rebase. Pass alone. Other approved work keeps running.",
  }),
}).check(
  Schema.makeFilter(({ effects, report, rebase, withdraw, yes: words }) => {
    if ([effects, report, rebase, withdraw, words].filter(Boolean).length !== 1)
      return "Pass exactly one of effects, yes, report, rebase or withdraw.";
    return effects ? problems(effects) : true;
  }),
);
export type Call = typeof Call.Type;

export function candidate({ effects }: Input) {
  const index = effects.findIndex(local);
  const effect = effects[index];
  if (effect?.type !== "deploy") return;
  const refs = revision(effect.body);
  if (!refs) throw new Error(instructions);
  return { ...refs, index };
}

export function name({ kind, target, body }: Pick<Item, "kind" | "target" | "body">) {
  if (kind === "post") return target;
  if (kind === "buy") {
    const brief = buyBrief(body);
    return typeof brief === "string" ? target : brief.name;
  }
  const brief = kind === "push" ? pushBrief(target, body) : deployBrief(target, body);
  return brief?.name ?? target;
}

export function ballot(bound: Bound, items: readonly Item[], none: string): Form.Option[] {
  const mark = digest(bound);
  return [
    ...items.map(({ id, kind, target }) => ({ value: yes(mark, id), label: `${headers[kind]} ${target}` })),
    { value: "hold", label: none },
  ];
}

export function form(
  { sessionID, messageID, id }: Pick<Tool.Context, "sessionID" | "messageID" | "id">,
  items: readonly Item[],
  formID = Form.ID.create(),
): Form.Info {
  return {
    id: formID,
    sessionID,
    title: "Publish",
    metadata: { kind: "publish", tool: { messageID, id }, offer: 2, items },
    fields: [
      {
        key: "decision",
        type: "multiselect",
        title: "Publish",
        custom: false,
        required: true,
        default: ["hold"],
        options: ballot({ form: formID, root: sessionID, items }, items, "Not now"),
      },
      { key: "changes", type: "string", title: "Changes" },
    ],
  };
}

export type Decision = { kind: "approved" } | { kind: "hold" } | { kind: "changes"; request: string };

export function decide(bound: Bound, answer: Form.Answer): Decision[] | undefined {
  const { decision, changes, ...rest } = answer;
  if (Object.keys(rest).length) return;
  if (changes !== undefined) {
    if (typeof changes !== "string" || !filled(changes) || changes.includes("\0") || bytes(changes) > 32 * 1024) return;
    return bound.items.map(() => ({ kind: "changes", request: changes }));
  }
  const ids = picked(bound, decision);
  return ids && bound.items.map(({ id }) => ({ kind: ids.includes(id) ? "approved" : "hold" }));
}
