import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";
import { runIt } from "../run/runner.ts";
import { caps, Check, Option, refusals, State, Terminal, Via, type Ask, type Lost, type Row } from "./rpc.ts";

export const Image = Schema.Struct({ mime: Schema.String, size: Schema.Int, sha256: Schema.String });
export type Image = typeof Image.Type;

export const FlowSnapshot = Schema.Struct({
  rev: Schema.Int,
  rounds: Schema.Int,
  steps: Schema.Array(Schema.Int),
  asks: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type FlowSnapshot = typeof FlowSnapshot.Type;

const Notice = Schema.Struct({
  id: Schema.String,
  to: Schema.String,
  text: Schema.String,
  description: Schema.String,
  state: Schema.Literals(["asked", "answered", "closed", "reopened", "ended"]),
  by: Schema.String,
  via: Schema.optionalKey(Via),
  delivered: Schema.Boolean,
  forwarded: Schema.optionalKey(Schema.Boolean),
});
export type Notice = typeof Notice.Type;

const Settled = Schema.Struct({
  by: Schema.String,
  via: Schema.optionalKey(Via),
  at: Schema.Number,
  ref: Schema.optionalKey(Schema.String),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  text: Schema.optionalKey(Schema.String),
  images: Schema.optionalKey(Schema.Array(Image)),
  why: Schema.optionalKey(Schema.String),
});
type Settled = typeof Settled.Type;

const Unpark = Schema.Struct({
  choice: Schema.String,
  session: Schema.String,
  at: Schema.Number,
  tries: Schema.optionalKey(Schema.Int),
  outcome: Schema.optionalKey(Schema.Literals(["released", "held", "replaced", "ended", "gone", "undo", "failed"])),
});
export type Unpark = typeof Unpark.Type;

export const Question = Schema.Struct({
  id: Schema.String,
  asker: Schema.String,
  parent: Schema.optionalKey(Schema.String),
  root: Schema.String,
  call: Schema.Struct({
    messageID: Schema.String,
    callID: Schema.String,
    flow: Schema.optionalKey(FlowSnapshot),
  }),
  at: Schema.Number,
  header: Schema.String,
  text: Schema.String,
  context: Schema.String,
  options: Schema.Array(Option),
  multiple: Schema.Boolean,
  wait: Schema.Boolean,
  approval: Schema.Boolean,
  check: Schema.optionalKey(Check),
  reraises: Schema.optionalKey(Schema.String),
  terminal: Schema.optionalKey(Terminal),
  digest: Schema.optionalKey(Schema.String),
  unpark: Schema.optionalKey(Unpark),
  state: State,
  settled: Schema.optionalKey(Settled),
  reopened: Schema.optionalKey(Schema.Number),
  notices: Schema.Array(Notice),
});
export type Question = typeof Question.Type;

export type Actor =
  | { readonly by: "user"; readonly via: typeof Via.Type }
  | { readonly by: string; readonly ancestor: boolean };
export type Given = {
  readonly choices?: readonly string[];
  readonly text?: string;
  readonly images?: readonly Image[];
};
type Kind = "own_question" | "approval_only" | "not_allowed" | "bad_answer" | "not_reopenable";
export type Refusal =
  | { readonly type: "lost"; readonly message: string; readonly data: Lost }
  | { readonly type: Kind; readonly message: string };
export type Decision = { readonly next: Question; readonly changed: boolean } | { readonly refuse: Refusal };

export const mint = () => `qst_${SessionMessage.ID.create().slice(4)}`;

export function create(
  ask: Ask,
  asker: { id: string; parent?: string; root: string },
  call: Question["call"],
  unpark?: Unpark,
  run?: { id: string; terminal: Terminal; digest: string },
) {
  const held = ask.check !== undefined;
  const approval = held || (ask.approval ?? false);
  const { flow, ...meta } = call;
  return {
    id: run?.id ?? mint(),
    asker: asker.id,
    ...(asker.parent ? { parent: asker.parent } : {}),
    root: asker.root,
    call: approval && flow ? { ...meta, flow } : meta,
    at: Date.now(),
    header: ask.header,
    text: ask.text,
    context: ask.context,
    options: ask.options ?? [],
    multiple: ask.multiple ?? false,
    wait: held || (ask.wait ?? false),
    approval,
    ...(ask.check ? { check: ask.check } : {}),
    ...(ask.reraises ? { reraises: ask.reraises } : {}),
    ...(run ? { terminal: run.terminal, digest: run.digest } : {}),
    ...(unpark ? { unpark } : {}),
    state: "open",
    notices: [],
  } satisfies Question;
}

export const releasing = ({ state, settled, unpark }: Question) =>
  unpark !== undefined &&
  unpark.outcome === undefined &&
  state === "answered" &&
  settled?.by === "user" &&
  !!settled.choices?.includes(unpark.choice);

export const dismissed = ({ wait }: Question, { state, by }: Notice) => state === "closed" && by === "user" && wait;

const user = (actor: Actor): actor is Extract<Actor, { by: "user" }> => actor.by === "user";

function stamp(actor: Actor, ref: string | undefined) {
  return { by: actor.by, ...(user(actor) ? { via: actor.via } : {}), at: Date.now(), ...(ref ? { ref } : {}) };
}

export function lost(question: Question): Lost {
  const { settled } = question;
  return {
    id: question.id,
    state: question.state,
    by: settled?.by ?? "",
    ...(settled?.via ? { via: settled.via } : {}),
    at: settled?.at ?? question.at,
    ...(settled?.choices ? { choices: settled.choices } : {}),
    ...(settled?.text ? { text: settled.text } : {}),
    ...(settled?.why ? { why: settled.why } : {}),
  };
}

const refuse = (type: Kind): Decision => ({ refuse: { type, message: refusals[type] } });

export const settledAlready = (question: Question): { readonly refuse: Refusal } => ({
  refuse: { type: "lost", message: refusals.lost, data: lost(question) },
});

export function invalid(question: Question, given: Given) {
  const choices = given.choices ?? [];
  const labels = new Set(question.options.map(({ label }) => label));
  if (!choices.length && !given.text?.trim() && !given.images?.length) return true;
  if (choices.some((choice) => !labels.has(choice)) || new Set(choices).size !== choices.length) return true;
  return !question.multiple && choices.length > 1;
}

/** A run its runner has started. Only the runner can say so, so no answer ever picks Run it. */
export const begun = (question: Question, via: typeof Via.Type): Question => ({
  ...question,
  state: "answered",
  settled: { by: "user", via, at: Date.now(), choices: [runIt] },
});

export const ran = (question: Question) => question.notices.some(({ state }) => state === "ended");

/** On a run card, any text or image makes the answer a comment. */
function commented(question: Question, given: Given): Given {
  if (!question.terminal || !(given.text?.trim() || given.images?.length)) return given;
  return { text: given.text, images: given.images };
}

export function answer(question: Question, actor: Actor, reply: Given, ref?: string): Decision {
  const given = commented(question, reply);
  if (!user(actor) && actor.by === question.asker) return refuse("own_question");
  if (!user(actor) && question.approval) return refuse("approval_only");
  if (invalid(question, given) || (question.terminal && given.choices?.includes(runIt))) return refuse("bad_answer");
  if (question.state !== "open") return settledAlready(question);
  const settled: Settled = {
    ...stamp(actor, ref),
    ...(given.choices?.length ? { choices: given.choices } : {}),
    ...(given.text?.trim() ? { text: given.text } : {}),
    ...(given.images?.length ? { images: given.images } : {}),
  };
  return { next: { ...question, state: "answered", settled }, changed: true };
}

export function close(question: Question, actor: Actor, why?: string, ref?: string): Decision {
  if (!user(actor) && actor.by !== question.asker && !actor.ancestor) return refuse("not_allowed");
  if (question.state !== "open") return settledAlready(question);
  const settled: Settled = { ...stamp(actor, ref), ...(why?.trim() ? { why } : {}) };
  return { next: { ...question, state: "closed", settled }, changed: true };
}

export function reopen(question: Question): Decision {
  if (question.state === "open") return { next: question, changed: false };
  if (question.state === "answered" || question.terminal) return refuse("not_reopenable");
  const { settled: _, ...rest } = question;
  return { next: { ...rest, state: "open", reopened: Date.now() }, changed: true };
}

export function row(question: Question, title: string, idle?: "idle" | "blocking"): Row {
  const { call: _call, notices: _notices, unpark: _unpark, digest: _digest, settled, ...rest } = question;
  if (!settled) {
    const waiting = question.state === "open" && idle !== undefined;
    return { ...rest, title, wait: question.wait || waiting, blocking: waiting && idle === "blocking" };
  }
  const { images, ...shown } = settled;
  return {
    ...rest,
    title,
    blocking: false,
    settled: { ...shown, ...(images?.length ? { images: images.length } : {}) },
  };
}

export function rank(item: Row) {
  if (item.state !== "open") return 4;
  if (item.approval && item.blocking) return 0;
  if (item.blocking) return 1;
  return item.approval ? 2 : 3;
}

const when = (item: Row) => (item.state === "open" ? item.at : -(item.settled?.at ?? item.at));

export function order(rows: readonly Row[]) {
  return rows.toSorted((a, b) => rank(a) - rank(b) || when(a) - when(b));
}

export function preview(text: string) {
  const points = Array.from(text);
  return points.length > caps.preview ? `${points.slice(0, caps.preview).join("")}…` : text;
}

export function previewRow(item: Row): Row {
  const text = item.settled?.text;
  if (!text) return item;
  const shown = preview(text);
  return shown === text ? item : { ...item, settled: { ...item.settled, text: shown } };
}

export function previewLost(item: Lost): Lost {
  const text = item.text;
  if (!text) return item;
  const shown = preview(text);
  return shown === text ? item : { ...item, text: shown };
}

const encoder = new TextEncoder();

export const fits = (rows: readonly Row[], budget: number, limit: number) => {
  const kept: Row[] = [];
  let used = 2;
  for (const item of rows) {
    const size = (kept.length ? 1 : 0) + encoder.encode(JSON.stringify(item)).length;
    if (kept.length >= limit || used + size > budget) break;
    used += size;
    kept.push(item);
  }
  return kept;
};
