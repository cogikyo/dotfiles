import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { MAX_ROOT_IDS, RootID } from "../focus/rpc.ts";
import { Item } from "../publish/item.ts";
import { Taken } from "../publish/rpc.ts";
import { plain, roles } from "./parse.ts";
import { Phase } from "./progress.ts";
import { stakes } from "./stake.ts";
import { Flow } from "./state.ts";

export const State = Schema.Struct({
  snoozing: Schema.optionalKey(Schema.Literal(true)),
  flow: Schema.optionalKey(Flow),
  goes: Schema.optionalKey(Schema.Array(Schema.Struct({ step: Schema.Int, at: Schema.Int, spent: Schema.Boolean }))),
});
export type State = typeof State.Type;

const Owner = Schema.Literals([...plain, ...roles] as const);
const Stake = Schema.optionalKey(Schema.Literals(stakes));

export const caps = {
  roots: MAX_ROOT_IDS,
  title: 80,
  headline: 120,
  steps: 40,
  after: 40,
  summary: 64 * 1024,
  reply: 256 * 1024,
  card: {
    summary: 600,
    detail: 240,
    seat: 40,
    effort: 16,
    errors: 12,
    error: 160,
    details: 24,
    bytes: 32 * 1024,
    fences: 4,
  },
} as const;

const encoder = new TextEncoder();

const escaped = /[<>&\u2028\u2029]/g;

export const bytes = (value: unknown) =>
  encoder.encode(
    JSON.stringify(value).replace(escaped, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
  ).length;

export const space = String.raw`\p{White_Space}`;

export const FormID = Schema.String.check(Schema.isPattern(/^frm_[A-Za-z0-9_-]{1,60}$/));

const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Text = (max: number) =>
  Schema.String.check(Schema.isMaxCodePoints(max), Schema.isPattern(/^[^\0]*$/, { expected: "text without NUL" }));

const Step = Schema.Struct({
  n: Positive,
  owner: Owner,
  headline: Text(caps.headline),
  phase: Phase,
  after: Schema.Array(Positive).check(Schema.isMaxLength(caps.after), Schema.isUnique()),
  items: Count,
  ticked: Count,
}).check(
  Schema.makeFilter(({ n, after }) => !after.includes(n) || `step ${n} waits on itself`),
  Schema.makeFilter(({ n, items, ticked }) => ticked <= items || `step ${n} ticks more than its items`),
);

export const Summary = Schema.Struct({
  root: RootID,
  rev: Positive,
  form_id: Schema.optionalKey(FormID),
  title: Text(caps.title).check(Schema.isPattern(new RegExp(`[^${space}]`, "u"), { expected: "a nonblank title" })),
  stake: Stake,
  status: Flow.fields.status,
  done: Count,
  total: Positive,
  you: Schema.Boolean,
  roles: Schema.Array(Owner).check(Schema.isUnique()),
  steps: Schema.Array(Step).check(Schema.isMaxLength(caps.steps)),
}).check(
  Schema.makeFilter(({ done, total }) => done <= total || "done exceeds total"),
  Schema.makeFilter(
    ({ total, steps }) => steps.length === Math.min(total, caps.steps) || `steps must hold min(total, ${caps.steps})`,
  ),
  Schema.makeFilter(({ steps }) => new Set(steps.map(({ n }) => n)).size === steps.length || "step numbers repeat"),
  Schema.makeFilter(({ total, steps }) => {
    if (total > caps.steps) return true;
    const known = new Set(steps.map(({ n }) => n));
    return steps.every(({ after }) => after.every((n) => known.has(n))) || "a step waits on a missing step";
  }),
);
export type Summary = typeof Summary.Type;

const Numbers = Schema.Array(Count).check(Schema.isMaxLength(caps.after), Schema.isUnique());
const Seat = Schema.optionalKey(Text(caps.card.seat));

const Row = Schema.Struct({
  n: Count,
  owner: Schema.Union([Owner, Schema.Literal("")]),
  scope: Seat,
  lane: Seat,
  model: Seat,
  effort: Schema.optionalKey(Text(caps.card.effort)),
  headline: Text(caps.headline),
  after: Numbers,
  details: Schema.Array(
    Schema.Struct({ kind: Schema.Literals(["item", "done", "if"]), text: Text(caps.card.detail) }),
  ).check(Schema.isMaxLength(caps.card.details)),
  repair: Schema.optionalKey(Schema.Struct({ to: Numbers, max: Positive })),
});

const Tracked = Schema.Struct({
  ...Row.fields,
  phase: Phase,
  ticks: Schema.optionalKey(Schema.Array(Positive).check(Schema.isMaxLength(caps.card.details), Schema.isUnique())),
  rounds: Schema.optionalKey(Count),
});

const heading = {
  title: Text(caps.title),
  stake: Stake,
  summary: Schema.optionalKey(Text(caps.card.summary)),
  partial: Schema.Boolean,
  errors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ line: Positive, message: Text(caps.card.error) })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(caps.card.errors),
    ),
  ),
  total: Count,
};

const fits = [
  Schema.makeFilter(
    ({ total, steps }: { total: number; steps: readonly unknown[] }) =>
      steps.length === Math.min(total, caps.steps) || `steps must hold min(total, ${caps.steps})`,
  ),
  Schema.makeFilter((card: object) => {
    const size = bytes(card);
    return size <= caps.card.bytes || `card is ${size} bytes, over ${caps.card.bytes}`;
  }),
] as const;

export const Card = Schema.Struct({ ...heading, steps: Schema.Array(Row) }).check(...fits);
export type Card = typeof Card.Type;

const slug = Schema.String.check(Schema.isPattern(/^[a-z0-9._-]{1,64}$/));
export const Choice = Schema.Struct({
  n: Positive,
  provider_id: slug,
  model_id: slug,
  variant: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,16}$/))),
});
export type Choice = typeof Choice.Type;

export const Editable = Schema.NonEmptyArray(Positive).check(
  Schema.makeFilter((steps) => steps.every((n, i) => !i || n > steps[i - 1]) || "Editable steps must be in order"),
);

export const Proposal = Schema.Struct({
  id: Schema.NonEmptyString,
  base: Count,
  was: Stake,
  card: Card,
  seats: Schema.Array(Choice),
  editable: Schema.optionalKey(Editable),
}).check(Schema.makeFilter((offer) => bytes(offer) <= 64 * 1024 || "Workflow exceeds 64 KiB"));
export type Proposal = typeof Proposal.Type;

export const Detail = Schema.Struct({
  ...heading,
  rev: Positive,
  status: Flow.fields.status,
  done: Count,
  steps: Schema.Array(Tracked),
}).check(...fits);
export type Detail = typeof Detail.Type;

export const Roots = Schema.Struct({ rootIDs: Schema.Array(RootID).check(Schema.isMaxLength(caps.roots)) });

export const ReviewMarker = Schema.Struct({
  root: RootID,
  status: Schema.Literals(["interrupted", "unconfirmed"]),
  formID: FormID,
  messageID: Schema.String.check(Schema.isPattern(/^msg_[A-Za-z0-9_-]{1,60}$/)),
});
export type ReviewMarker = typeof ReviewMarker.Type;

export const Reply = Schema.Struct({
  summaries: Schema.Array(Summary).check(Schema.isMaxLength(caps.roots)),
  deferred: Schema.Array(RootID).check(Schema.isMaxLength(caps.roots)),
}).check(
  Schema.makeFilter((reply) => {
    const size = bytes({ output: reply });
    return size <= caps.reply || `reply is ${size} bytes, over ${caps.reply}`;
  }),
);
export type Reply = typeof Reply.Type;

const session = { sessionID: Schema.String };
const output = Schema.toStandardSchemaV1(State);

export const api = Rpc.define({
  id: "workflow",
  methods: {
    state: { input: Schema.toStandardSchemaV1(Schema.Struct(session)), output },
    link: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ ...session, step: Positive, rev: Positive, approval: Flow.fields.approval }),
      ),
      output,
    },
    stop: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: RootID, formID: FormID })),
      output: Schema.toStandardSchemaV1(Schema.Struct({})),
      errors: { stale: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })) },
    },
    match: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...session, items: Schema.Array(Item) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ goes: Schema.Array(Schema.String) })),
    },
    spend: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...session, go: Schema.String, item: Item, by: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ refused: Schema.optionalKey(Schema.String) })),
    },
    retire: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...session, form: Schema.String, items: Schema.Array(Item) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({})),
    },
    taken: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...session, formID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ state: Taken })),
    },
    summaries: { input: Schema.toStandardSchemaV1(Roots), output: Schema.toStandardSchemaV1(Reply) },
    reviews: {
      input: Schema.toStandardSchemaV1(Roots),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ reviews: Schema.Array(ReviewMarker).check(Schema.isMaxLength(caps.roots)) }),
      ),
    },
    parse: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ texts: Schema.Array(Schema.String) })),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ cards: Schema.Array(Schema.Array(Card).check(Schema.isMaxLength(caps.card.fences))) }),
      ),
    },
    detail: {
      input: Schema.toStandardSchemaV1(Schema.Struct(session)),
      output: Schema.toStandardSchemaV1(Schema.Struct({ card: Schema.optionalKey(Detail) })),
    },
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(
        Schema.Struct({
          root: Schema.String,
          ended: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
        }),
      ),
    },
  },
});
