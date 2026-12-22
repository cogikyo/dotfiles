import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { isLabel, sentRole } from "./rules.ts";

const Label = Schema.String.check(
  Schema.makeFilter(isLabel, { message: "Expected a direct collab/<file>.md or a known Collab role file." }),
);

export const Files = Schema.Array(Label).check(
  Schema.makeFilter((files) => files.filter(sentRole).length <= 1, {
    message: "Expected at most one Collab role file.",
  }),
);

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
