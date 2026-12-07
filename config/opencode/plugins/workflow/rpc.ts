import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { MAX_ROOT_IDS, RootID } from "../drive/rpc.ts";
import { plain, roles } from "./parse.ts";
import { Phase } from "./progress.ts";
import { Flow } from "./state.ts";

export const State = Schema.Struct({ flow: Schema.optionalKey(Flow) });
export type State = typeof State.Type;

const Owner = Schema.Literals([...plain, ...roles] as const);

export const caps = {
  roots: MAX_ROOT_IDS,
  title: 80,
  headline: 120,
  steps: 40,
  after: 40,
  summary: 64 * 1024,
  reply: 256 * 1024,
} as const;

const encoder = new TextEncoder();

export const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

export const space = String.raw`\p{White_Space}`;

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
  title: Text(caps.title).check(Schema.isPattern(new RegExp(`[^${space}]`, "u"), { expected: "a nonblank title" })),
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

export const Roots = Schema.Struct({ rootIDs: Schema.Array(RootID).check(Schema.isMaxLength(caps.roots)) });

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
    pause: { input: Schema.toStandardSchemaV1(Schema.Struct(session)), output },
    link: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...session, step: Schema.Int })),
      output,
    },
    summaries: { input: Schema.toStandardSchemaV1(Roots), output: Schema.toStandardSchemaV1(Reply) },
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
