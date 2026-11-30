import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

const View = Schema.Struct({
  name: Schema.String,
  links: Schema.Array(Schema.String),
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
