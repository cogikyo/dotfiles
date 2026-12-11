import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { isLabel } from "./rules.ts";

const Label = Schema.String.check(
  Schema.makeFilter(isLabel, { message: "A label is collab/<file>.md naming one file directly in collab/." }),
);

export const Files = Schema.Array(Label);

const session = { sessionID: Schema.String };

export const api = Rpc.define({
  id: "collab",
  methods: {
    state: {
      input: Schema.toStandardSchemaV1(Schema.Struct(session)),
      output: Schema.toStandardSchemaV1(Schema.Struct({ files: Schema.optionalKey(Files) })),
    },
    sent: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ ...session, agent: Schema.String, files: Files })),
      output: Schema.toStandardSchemaV1(Schema.Struct({})),
    },
  },
  events: { changed: { schema: Schema.toStandardSchemaV1(Schema.Struct(session)) } },
});
