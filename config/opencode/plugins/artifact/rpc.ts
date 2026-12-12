import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const Slot = Schema.Struct({
  snapshot: Schema.String.check(
    Schema.isPattern(/^[\w.-]+$/u, { message: "A snapshot is a hyprd browser snapshot name such as `leadpier`." }),
  ),
  tab: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
});
export type Slot = typeof Slot.Type;

const View = Schema.Struct({
  name: Schema.String,
  links: Schema.Array(Schema.String),
  slot: Schema.optionalKey(Slot),
  sessions: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
});
export type View = typeof View.Type;

const State = Schema.Struct({ artifact: Schema.optionalKey(View) });

export const api = Rpc.define({
  id: "artifact",
  methods: {
    state: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(State),
    },
  },
  events: { changed: { schema: Schema.toStandardSchemaV1(Schema.Struct({})) } },
});
