import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const MAX_ROOT_IDS = 100;
export const RootID = Schema.String.check(Schema.isPattern(/^ses_[A-Za-z0-9_-]{1,60}$/));
export const DriveAt = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/),
);
export const DriveStatus = Schema.Literals(["on", "off", "unavailable"]);
export type DriveStatus = typeof DriveStatus.Type;

export const DriveState = Schema.Struct({
  root: RootID,
  status: DriveStatus,
  at: Schema.optional(DriveAt),
});
export type DriveState = typeof DriveState.Type;

export const StatesInput = Schema.Struct({
  rootIDs: Schema.Array(RootID).check(Schema.isMaxLength(MAX_ROOT_IDS)),
});
export type StatesInput = typeof StatesInput.Type;

export const StatesOutput = Schema.Struct({
  states: Schema.Array(DriveState).check(Schema.isMaxLength(MAX_ROOT_IDS)),
});
export type StatesOutput = typeof StatesOutput.Type;

const session = { sessionID: Schema.String };
const State = Schema.Struct({ root: Schema.String, on: Schema.Boolean });
export const EnableResult = Schema.Literals(["enabled", "preserved", "unavailable", "uncertain"]);

export const api = Rpc.define({
  id: "drive",
  methods: {
    state: { input: Schema.toStandardSchemaV1(Schema.Struct(session)), output: Schema.toStandardSchemaV1(State) },
    set: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...session, on: Schema.Boolean })),
      output: Schema.toStandardSchemaV1(State),
    },
    enableIfUnset: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: RootID })),
      output: Schema.toStandardSchemaV1(EnableResult),
    },
    states: {
      input: Schema.toStandardSchemaV1(StatesInput),
      output: Schema.toStandardSchemaV1(StatesOutput),
    },
  },
  events: { changed: { schema: Schema.toStandardSchemaV1(State) } },
});
