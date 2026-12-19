import { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Schema } from "effect";

const types = ["push", "deploy", "post"] as const;
type Type = (typeof types)[number];

export const headers = { push: "Push", deploy: "Deploy", post: "Post" } satisfies Record<Type, string>;

const bytes = (text: string) => Buffer.byteLength(text);
const filled = (text: string) => text.trim() !== "" && text.isWellFormed();

const destination = "~/dotfiles master (OpenCode plugins)";
export const guidance =
  "Put the environment in target (one line naming environment, destination, branch or ref). Body — Push: the commits. Deploy: after any required local revision preamble, start with one plain sentence saying what changes for the user, then state automatic consequences and all material risk succinctly before Details; exact revision is required (it can go under Details except the mandatory local prefix), with optional background after a blank line, then Details: on its own line. Post: the exact draft.";
export const instructions = `Offer a local OpenCode plugin fast-forward only when ready to land on approval. Ask separately for prerequisites, unrelated or conditional effects. Use one deploy with target "${destination}" and body starting "master BASE\\nTOPIC TIP\\n" before the deploy body. Use full lowercase commit IDs and a local topic branch name.`;

const revisionPrefix = /^master [a-f0-9]{40}\n[\w][\w./-]* [a-f0-9]{40}\n/u;
const detailsBoundary = /\n[ \t]*\nDetails:[ \t]*\n/u;
const leadingBlankLines = /^(?:[ \t]*\n)+/u;
const trailingBlankLines = /(?:\n[ \t]*)+$/u;

export type DeployBrief = {
  target: string;
  lead: string;
  note: string;
  details: string;
  refs: string;
};

export function deployBrief(target: string, body: string): DeployBrief {
  const matched = target === destination ? (revisionPrefix.exec(body)?.[0] ?? "") : "";
  const refs = matched.replace(/\n+$/u, "");
  const rest = body.slice(matched.length).replace(leadingBlankLines, "");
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
  if (nl < 0) return { target, lead: summary.trimEnd(), note: "", details, refs };
  return {
    target,
    lead: summary.slice(0, nl).trimEnd(),
    note: summary.slice(nl + 1).replace(leadingBlankLines, ""),
    details,
    refs,
  };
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
