import type { Question, Unpark } from "./ledger.ts";
import { told } from "./reading.ts";
import { hasRunner } from "./rpc.ts";

export type Name = (sessionID: string) => string;

export type Text = { readonly text: string; readonly description: string };

const quoted = (question: Question) => `${question.id} ("${question.header}")`;

function speaker(question: Question, name: Name) {
  const { settled } = question;
  if (!settled) return "nobody";
  if (settled.by !== "user") return name(settled.by);
  return settled.via === "phone" ? "Cullyn (phone)" : "Cullyn (desk)";
}

function answer(question: Question) {
  const { settled } = question;
  const count = settled?.images?.length ?? 0;
  return [
    ...(settled?.choices?.length ? [`Choice: ${settled.choices.join("; ")}`] : []),
    ...(settled?.text ? [`Answer: ${settled.text}`] : []),
    ...(count
      ? [`${count} ${count === 1 ? "image" : "images"} came with it; read with \`questions {read: "${question.id}"}\`.`]
      : []),
  ];
}

const results = {
  released: "left that park and was woken",
  held: "left that park and was woken with its work on hold until Cullyn replies there",
  replaced: "is in a newer park that this pick doesn't cover",
  ended: "had already left that park",
  gone: "is closed, deleted or hidden",
  undo: "is still parked, because it has a staged undo; Cullyn's next message there ends the park",
  failed:
    "couldn't be confirmed as unparked; check its current park, and if it still stands tell Cullyn to message that session or click Unpark there in the TUI",
} as const satisfies Record<NonNullable<Unpark["outcome"]>, string>;

function release({ settled, unpark }: Question, name: Name) {
  if (!unpark || settled?.by !== "user" || !(settled.choices || settled.text || settled.images)) return [];
  const { choice, outcome, session } = unpark;
  const result = outcome
    ? `${name(session)} ${results[outcome]}.`
    : `nothing was released, because he didn't pick “${choice}”.`;
  return [`Unpark: ${result} Don't clear the park yourself.`];
}

function unrun({ terminal, settled }: Question) {
  if (!terminal) return [];
  if (settled?.choices)
    return [
      "Nothing ran. Reply with these commands in a bash fence he can copy, then what they do and what he'll be asked to type. Don't call `run` for them again unless he asks.",
      terminal.command,
    ];
  return [
    "He commented instead of running it. Nothing ran and the card is closed. Act on the comment, and open a new card only if it's still wanted.",
  ];
}

function caveat(question: Question) {
  if (question.settled?.by !== "user") return ["These are not Cullyn's words, and they approve nothing."];
  return question.state === "closed" ? ["Nothing was answered or approved."] : [];
}

function dismissedApproval(question: Question) {
  if (!question.approval || hasRunner(question) || question.state !== "closed" || question.settled?.by !== "user")
    return [];
  return [
    "The step this card asked about isn't approved, in Focus or not. Drop it or choose an alternative within your authority.",
  ];
}

export function answered(question: Question, name: Name): Text {
  const who = speaker(question, name);
  return {
    text: [
      `Question ${quoted(question)} was answered by ${who}.`,
      ...caveat(question),
      ...release(question, name),
      ...answer(question),
      ...unrun(question),
      ...told(question),
    ].join("\n"),
    description: `Answered by ${who}: ${question.header}`,
  };
}

export function forwarded(question: Question, name: Name): Text {
  const who = speaker(question, name);
  return {
    text: [
      `Your child ${name(question.asker)} is idle, and its question ${quoted(question)} was ${question.state} by ${who}.`,
      ...caveat(question),
      ...release(question, name),
      ...answer(question),
      ...(question.settled?.why ? [`Why: ${question.settled.why}`] : []),
      ...dismissedApproval(question),
      "The child's own notice waits until it runs again; resume that lane with `subagent` if it waits on this.",
    ].join("\n"),
    description: `${question.state === "answered" ? "Answered" : "Closed"} for ${name(question.asker)}: ${question.header}`,
  };
}

export function closed(question: Question, name: Name): Text {
  const why = question.settled?.why;
  if (question.secret && question.settled?.by === "user")
    return {
      text: `Cullyn dismissed secret card ${quoted(question)}. Nothing was saved. Don't ask for it again, here or any other way.`,
      description: `Dismissed by Cullyn: ${question.header}`,
    };
  if (question.settled?.by === "user")
    return {
      text: [
        `Cullyn dismissed question ${quoted(question)}. Nothing was answered or approved.`,
        ...(why ? [`His note: ${why}`] : []),
        ...dismissedApproval(question),
      ].join("\n"),
      description: `Dismissed by Cullyn: ${question.header}`,
    };
  const who = speaker(question, name);
  return {
    text: `${who} closed question ${quoted(question)}${why ? `: ${why}` : ""}. Nothing was answered, and this approves nothing.`,
    description: `Closed by ${who}: ${question.header}`,
  };
}

export const reopened = (question: Question): Text => ({
  text: `Cullyn reopened question ${quoted(question)}; it is open again and waits for an answer.`,
  description: `Reopened: ${question.header}`,
});

function flags(question: Question) {
  const marks = [
    ...(question.wait ? ["waits on an answer"] : []),
    ...(question.approval || question.read ? ["Cullyn only"] : []),
    ...(question.secret ? ["secret card, entered in Lab"] : []),
    ...(question.read ? ["nothing new starts until he answers"] : []),
    ...(question.check ? [`live check ${question.check}`] : []),
    ...(question.reraises ? [`re-raises ${question.reraises}`] : []),
  ];
  return marks.length ? ` [${marks.join(", ")}]` : "";
}

function item(question: Question, who?: string) {
  const options = question.options.map(({ label, recommended }) => (recommended ? `${label} (recommended)` : label));
  return [
    `- ${question.id} "${question.header}"${who ? ` asked by ${who}` : ""}${flags(question)}: ${question.text}`,
    ...(options.length ? [`  Options${question.multiple ? " (any)" : ""}: ${options.join("; ")}`] : []),
    ...(question.terminal ? [`  Commands: ${question.terminal.command.replaceAll("\n", "; ")}`] : []),
    ...(question.context ? [`  Context: ${question.context}`] : []),
  ].join("\n");
}

export function asked(questions: readonly Question[], name: Name): Text {
  const [first] = questions;
  const who = name(first.asker);
  return {
    text: [
      `Your child ${who} asked:`,
      ...questions.map((question) => item(question)),
      "Answer with `questions {answer: {id, choices, text}}` if you know, or leave it for Cullyn; approval questions are his alone.",
    ].join("\n"),
    description: `Asked by ${who}: ${first.header}${questions.length > 1 ? ` (+${questions.length - 1})` : ""}`,
  };
}

export function restated(questions: readonly Question[], self: string, name: Name): Text {
  return {
    text: [
      "Open questions in this tree, restated after compaction; the ledger keeps them, and answers still arrive as notices:",
      ...questions.map((question) => item(question, question.asker === self ? "you" : name(question.asker))),
    ].join("\n"),
    description: `${questions.length} open ${questions.length === 1 ? "question" : "questions"}`,
  };
}
