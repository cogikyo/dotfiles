import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const MAX_ROOT_IDS = 100;
export const RootID = Schema.String.check(Schema.isPattern(/^ses_[A-Za-z0-9_-]{1,60}$/));
const From = Schema.optionalKey(Schema.Union([RootID, Schema.Literal("hidden")]));
export const At = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/),
);

export const FocusState = Schema.Struct({
  root: RootID,
  status: Schema.Literals(["on", "off", "unavailable"]),
  at: Schema.optionalKey(At),
  from: From,
  formID: Schema.optionalKey(Schema.NonEmptyString),
  discussion: Schema.optionalKey(Schema.Literal(true)),
});
export type FocusState = typeof FocusState.Type;

const Followed = Schema.Literals(["followed", "cycle"]);
export type Followed = typeof Followed.Type;

export const api = Rpc.define({
  id: "focus",
  methods: {
    states: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          rootIDs: Schema.Array(RootID).check(Schema.isMaxLength(MAX_ROOT_IDS)),
          includeFormID: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ states: Schema.Array(FocusState).check(Schema.isMaxLength(MAX_ROOT_IDS)) }),
      ),
    },
    set: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ sessionID: RootID, on: Schema.Literal(false), formID: Schema.NonEmptyString }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ root: RootID, on: Schema.Boolean, from: From })),
      errors: { stale: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: RootID })) },
    },
    follow: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          sessionID: RootID,
          under: RootID,
          title: Schema.optionalKey(Schema.String),
          metadata: Schema.Record(Schema.String, Schema.MutableJson),
        }),
      ),
      output: Schema.toStandardSchemaV1(Followed),
    },
  },
  events: { changed: { schema: Schema.toStandardSchemaV1(Schema.Struct({ root: RootID, on: Schema.Boolean })) } },
});
