import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { split } from "../sessions/tags.ts";

export function pinned(title: string | undefined) {
  const { plain } = split(title ?? "");
  return /\p{Lu}/u.test(plain) && !/\p{Ll}/u.test(plain);
}

const input = { sessionID: Schema.String };
const Result = Schema.toStandardSchemaV1(Schema.Struct({ title: Schema.String }));

export const api = Rpc.define({
  id: "retitle",
  methods: {
    now: { input: Schema.toStandardSchemaV1(Schema.Struct(input)), output: Result },
    caps: { input: Schema.toStandardSchemaV1(Schema.Struct({ ...input, on: Schema.Boolean })), output: Result },
  },
  events: {},
});
