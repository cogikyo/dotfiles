import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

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

const empty = Schema.toStandardSchemaV1(Schema.Struct({}));
export const api = Rpc.define({
  id: "publish",
  methods: {
    list: {
      input: empty,
      output: Schema.toStandardSchemaV1(Schema.Struct({ releases: Schema.Array(Row), omitted: Schema.Int })),
    },
  },
  events: { changed: { schema: empty } },
});
