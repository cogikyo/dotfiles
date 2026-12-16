import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const api = Rpc.define({
  id: "openai-guard",
  methods: {
    probe: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, modelID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.String),
    },
  },
  events: {},
});
