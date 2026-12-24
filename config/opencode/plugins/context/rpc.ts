import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { RootID } from "../focus/rpc.ts";
import { order } from "./breakdown.ts";
import { reasons } from "./count.ts";

export const maxRows = 200;
const Group = Schema.Literals(order);
const Input = Schema.Struct({
  sessionID: RootID,
  group: Schema.optionalKey(Group),
  window: Schema.Struct({ model: Schema.optionalKey(Schema.Struct({ id: Schema.String, providerID: Schema.String })) }),
  prompt: Schema.Unknown,
});
export type Input = typeof Input.Type;

const field = Schema.optional(Schema.Int);
const measured = {
  message_id: Schema.String,
  total: Schema.Int,
  reported: Schema.Struct({ input: field, cache_read: field, cache_write: field, output: field, reasoning: field }),
};
const figure = { tokens: Schema.Int, rebuilt: Schema.optional(Schema.Boolean) };
const Row = Schema.Union([
  Schema.Struct({ name: Schema.NonEmptyString, ...figure }),
  Schema.Struct({ message_id: Schema.String, at: Schema.String, tokens: Schema.Int }),
]);
const Result = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["none", "unavailable"]) }),
  Schema.Struct({ status: Schema.Literal("reported"), ...measured }),
  Schema.Struct({ status: Schema.Literal("failed"), ...measured, reason: Schema.Literals(reasons) }),
  Schema.Struct({
    status: Schema.Literal("ok"),
    ...measured,
    groups: Schema.Array(Schema.Struct({ id: Group, ...figure })),
    rows: Schema.optional(Schema.Array(Row).check(Schema.isMaxLength(maxRows))),
    folded: Schema.optional(Schema.Struct({ count: Schema.Int, tokens: Schema.Int })),
  }),
]);
export type Result = typeof Result.Type;

const empty = Schema.toStandardSchemaV1(Schema.Struct({}));
export const api = Rpc.define({
  id: "context",
  methods: {
    probe: { input: empty, output: empty },
    split: { input: Schema.toStandardSchemaV1(Input), output: Schema.toStandardSchemaV1(Result) },
  },
  events: {},
});
