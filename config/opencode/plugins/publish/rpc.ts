import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { kinds } from "./item.ts";

export const State = Schema.Literals([
  "registering",
  "queued",
  "opening",
  "review",
  "settling",
  "answered",
  "landing",
  "landed",
  "held",
  "changes",
  "interrupted",
  "stale",
]);
export const Reason = Schema.Literals(["cancelled", "reload", "session", "unknown", "unused", "failed", "refs"]);

export const Row = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  title: Schema.String,
  target: Schema.String,
  local: Schema.Boolean,
  startedAt: Schema.Int,
  updatedAt: Schema.Int,
  state: State,
  reason: Schema.optionalKey(Reason),
  formID: Schema.optionalKey(Schema.String),
  blockedBy: Schema.optionalKey(Schema.String),
});
export type Row = typeof Row.Type;

export const active = (row: Pick<Row, "state" | "local">) =>
  ["registering", "queued", "opening", "review", "settling", "landing"].includes(row.state) ||
  (row.local && row.state === "answered");

export const Stage = Schema.Literals(["held", "waiting", "started", "done", "failed", "unknown", "unreached"]);
export type Stage = typeof Stage.Type;

export const Shipped = Schema.Struct({
  callID: Schema.String,
  form: Schema.optionalKey(Schema.String),
  ended: Schema.optionalKey(Schema.Int),
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(kinds),
      name: Schema.String,
      target: Schema.String,
      state: Stage,
      note: Schema.optionalKey(Schema.String),
      reported: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type Shipped = typeof Shipped.Type;

const Progress = Schema.Struct({
  callID: Schema.String,
  formID: Schema.optionalKey(Schema.String),
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(kinds),
      target: Schema.String,
      state: Stage,
      reported: Schema.optionalKey(Schema.Boolean),
      note: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type Progress = typeof Progress.Type;
const Live = Schema.Struct({ root: Schema.String, at: Schema.Int, ...Progress.fields });

export const Taken = Schema.Literals(["saved", "open", "lost"]);

const empty = Schema.toStandardSchemaV1(Schema.Struct({}));
export const api = Rpc.define({
  id: "publish",
  methods: {
    list: {
      input: empty,
      output: Schema.toStandardSchemaV1(Schema.Struct({ releases: Schema.Array(Row), omitted: Schema.Int })),
    },
    set: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ set: Schema.optionalKey(Shipped) })),
    },
    taken: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, formID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ state: Taken })),
    },
    live: { input: empty, output: Schema.toStandardSchemaV1(Schema.Struct({ sets: Schema.Array(Live) })) },
  },
  events: { changed: { schema: empty } },
});
