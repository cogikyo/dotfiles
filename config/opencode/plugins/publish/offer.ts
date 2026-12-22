import { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Schema } from "effect";

const types = ["push", "deploy", "post"] as const;
type Type = (typeof types)[number];

export const headers = { push: "Push", deploy: "Deploy", post: "Post" } satisfies Record<Type, string>;

const bytes = (text: string) => Buffer.byteLength(text);
const filled = (text: string) => text.trim() !== "" && text.isWellFormed();

const destination = "~/dotfiles master (OpenCode plugins)";
const kinds = ["Ship", "Rocket", "Package"] as const;
export type Kind = (typeof kinds)[number];
const shape = `<Ship, Rocket or Package>: <name, 1–40 characters>
<one or two plain sentences on what changes for the user, one line, at most 144 characters>

Steps:
- <each automatic step, in order>

Risks:
- <each material risk; if none, replace this list with one line: Risks: none known>

Details:
<exact revision, then optional background>`;
export const guidance = `Put the environment in target (one line naming environment, destination, branch or ref). Body — Push: the commits. Post: the exact draft. Deploy: pick Ship for several changes going out together, even to production, Rocket for one change reaching production, or Package for anything else (preview, tool, library, local plugin landing). Use exactly this shape, after any required local revision preamble:\n${shape}`;
export const instructions = `Offer a local OpenCode plugin fast-forward only when ready to land on approval. Ask separately for prerequisites, unrelated or conditional effects. Use one deploy with target "${destination}" and body starting "master BASE\\nTOPIC TIP\\n" directly before the deploy body. Use full lowercase commit IDs and a local topic branch name.`;

const revisionPrefix = /^master [a-f0-9]{40}\n[\w][\w./-]* [a-f0-9]{40}\n/u;
const detailsBoundary = /\n[ \t]*\nDetails:[ \t]*\n/u;
const leadingBlankLines = /^(?:[ \t]*\n)+/u;
const trailingBlankLines = /(?:\n[ \t]*)+$/u;

type Heading = { kind: Kind; name: string; lead: string };
type Sections = Heading & { steps: string[]; risks: string[]; details: string };
type Legacy = { lead: string; note: string; details: string };
export type DeployBrief = { target: string; refs: string } & (Sections | Legacy);

const bullets = String.raw`((?:\n- \S.*(?:\n[ \t]+\S.*)*)+)$`;
const stepList = new RegExp(`^Steps:${bullets}`, "u");
const riskList = new RegExp(`^Risks:(?: none known$|${bullets})`, "u");
const items = (list: string) => list.slice(3).split("\n- ");

function heading([title, ...context]: string[]): Heading | string {
  const [, label, rest] = /^(\p{L}+):(.*)$/su.exec(title) ?? [];
  if (!label)
    return 'The deploy type is missing. Start with "Ship: <name>", "Rocket: <name>" or "Package: <name>", directly after any local revision lines.';
  const kind = kinds.find((item) => item === label);
  const name = /^ (?!.*\t)(\S(?:.{0,38}\S)?)$/u.exec(rest)?.[1];
  const lead = context.join(" ");
  const size = Array.from(lead).length;
  const problems: string[] = [];
  if (!kind)
    problems.push(`"${label}:" is not a deploy type. Use "Ship:", "Rocket:" or "Package:" in that exact case.`);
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

function sections(text: string): Sections | string {
  const [head, second = "", third = "", ...rest] = text.split("\n\n");
  const top = heading(head.split("\n"));
  if (typeof top === "string") return top;
  const steps = stepList.exec(second);
  if (!steps)
    return '"Steps:" is missing or malformed. Put it after the context and one blank line, start each item with "- ", indent wrapped lines and leave no blank lines between items.';
  const risks = riskList.exec(third);
  if (!risks)
    return '"Risks:" is missing or malformed. Put it after the steps and one blank line, as "- " items like the steps, or as the single line "Risks: none known".';
  const details = /^Details:\n(?=\s*\S)([\s\S]+)$/u.exec(rest.join("\n\n"));
  if (!details)
    return '"Details:" is missing or malformed. Put it on its own line after the risks and one blank line, with the exact revision under it.';
  return {
    ...top,
    steps: items(steps[1]),
    risks: risks[1] ? items(risks[1]) : [],
    details: details[1].replace(leadingBlankLines, "").replace(trailingBlankLines, ""),
  };
}

function legacy(text: string): Legacy {
  const rest = text.replace(leadingBlankLines, "");
  const cut = detailsBoundary.exec(rest);
  let summary = rest;
  let details = "";
  if (cut && rest.slice(0, cut.index).trim() !== "") {
    summary = rest.slice(0, cut.index);
    details = rest
      .slice(cut.index + cut[0].length)
      .replace(leadingBlankLines, "")
      .replace(trailingBlankLines, "");
  }
  summary = summary.replace(trailingBlankLines, "");
  const nl = summary.indexOf("\n");
  if (nl < 0) return { lead: summary.trimEnd(), note: "", details };
  return { lead: summary.slice(0, nl).trimEnd(), note: summary.slice(nl + 1).replace(leadingBlankLines, ""), details };
}

function split(target: string, body: string) {
  const refs = target === destination ? (revisionPrefix.exec(body)?.[0] ?? "") : "";
  return { refs: refs.trimEnd(), text: body.slice(refs.length) };
}

export function deployBrief(target: string, body: string): DeployBrief {
  const { refs, text } = split(target, body);
  const parsed = sections(text);
  return { target, refs, ...(typeof parsed === "string" ? legacy(text) : parsed) };
}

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

const local = ({ type, target }: { type: Type; target: string }) => type === "deploy" && target.trim() === destination;

const Target = Schema.String.check(
  Schema.makeFilter(
    (text: string) =>
      (filled(text) && !/\p{Cc}/u.test(text) && bytes(text) <= 200) ||
      "Give the target as one nonblank line of at most 200 bytes.",
  ),
).annotate({ description: "One line naming the environment, destination, branch or ref." });

const Body = Schema.String.check(
  Schema.makeFilter(
    (text: string) =>
      (filled(text) && !/(?![\n\t])\p{Cc}/u.test(text)) ||
      "Give a nonblank body without control characters other than newlines and tabs.",
  ),
).annotate({ description: "Exactly what the user approves." });

const Action = Schema.Struct({ type: Schema.Literals(types), target: Target, body: Body }).check(
  Schema.makeFilter((effect) => {
    const { target, body } = effect;
    if (bytes(`${target}\n\n${body}`) > 4000) return "Keep each target and body within 4000 bytes together.";
    return !local(effect) || (target === destination && !!revision(body)) || instructions;
  }),
);

export const Input = Schema.Struct({
  effects: Schema.Array(Action)
    .check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4),
      Schema.makeFilter((effects) => effects.filter(local).length <= 1 || instructions),
    )
    .annotate({ description: "1–4 effects, each answered on its own, in the order the user should review them." }),
});
export type Input = typeof Input.Type;

export const Offer = Input.check(
  Schema.makeFilter(({ effects }) =>
    effects.flatMap(({ type, target, body }, index) => {
      const problem = type === "deploy" && sections(split(target, body).text);
      return typeof problem === "string"
        ? [{ path: ["effects", index, "body"], issue: `${problem} A deploy body has this shape:\n${shape}` }]
        : [];
    }),
  ),
);

type Effect = Input["effects"][number];

export function candidate({ effects }: Input) {
  const index = effects.findIndex(local);
  if (index < 0) return;
  const refs = revision(effects[index].body);
  if (!refs) throw new Error(instructions);
  return { ...refs, index };
}

export function form(
  { sessionID, messageID, id }: Pick<Tool.Context, "sessionID" | "messageID" | "id">,
  { effects: [first, ...rest] }: Input,
  formID = Form.ID.create(),
): Form.Info {
  const field = ({ type, target, body }: Effect, index: number): Form.Field => ({
    key: `q${index}`,
    type: "string",
    title: headers[type],
    description: `${target}\n\n${body}`,
    custom: true,
    required: true,
    options: [
      { value: "hold", label: "Not now" },
      { value: `${type}:${formID}`, label: headers[type] },
    ],
  });
  return {
    id: formID,
    sessionID,
    title: "Publish",
    metadata: { kind: "publish", tool: { messageID, id } },
    fields: [field(first, 0), ...rest.map((effect, index) => field(effect, index + 1))],
  };
}

export type Decision = { kind: "approved" } | { kind: "hold" } | { kind: "changes"; request: string };

export function decide({ effects }: Input, formID: string, answer: Form.Answer) {
  if (Object.keys(answer).length !== effects.length) return;
  const decisions: Decision[] = [];
  for (const [index, { type }] of effects.entries()) {
    const value = answer[`q${index}`];
    if (typeof value !== "string" || !filled(value) || value.includes("\0") || bytes(value) > 32 * 1024) return;
    if (value === `${type}:${formID}`) decisions.push({ kind: "approved" });
    else if (value === "hold") decisions.push({ kind: "hold" });
    else decisions.push({ kind: "changes", request: value });
  }
  return decisions;
}

const outcomes = { approved: "approved", hold: "not now", changes: "changes requested" } satisfies Record<
  Decision["kind"],
  string
>;

const steps = {
  approved: "Run exactly this effect once.",
  hold: "Do not run it or offer it again unless the user returns to it.",
  changes: "Do not run it. Apply the request, then call publish again for a fresh approval.",
} satisfies Record<Decision["kind"], string>;

export function note(
  { effects }: Input,
  decisions: readonly Decision[],
  formID: string,
  landing?: { index: number; step: string },
) {
  const lines = effects.flatMap(({ type, target, body }, index) => {
    const decision = decisions[index];
    return [
      `${index + 1}. ${headers[type]} ${outcomes[decision.kind]}. ${landing?.index === index ? landing.step : steps[decision.kind]}`,
      `   Target: ${JSON.stringify(target)}`,
      `   Content: ${JSON.stringify(body)}`,
      ...(decision.kind === "changes" ? [`   Request: ${JSON.stringify(decision.request)}`] : []),
    ];
  });
  return {
    text: [
      `The user answered Publish form ${formID}. The plugin ran nothing.`,
      ...lines,
      "An approval covers only that exact target and content, once. It does not cover other effects or changed versions.",
    ].join("\n"),
    description: `Publish: ${effects.map(({ type }, index) => `${headers[type]} ${outcomes[decisions[index].kind]}`).join(", ")}`,
    resume: decisions.some(({ kind }) => kind !== "hold"),
    decisions: decisions.map(({ kind }) => kind),
  };
}
