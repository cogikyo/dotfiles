import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const limits = [
  "provider.rate-limit",
  "provider.quota",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
  "provider.free-limit",
  "provider.go-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
] as const;

const set: ReadonlySet<string> = new Set(limits);

export const limit = (error: { readonly type: string }) => set.has(error.type);

export const Limit = Schema.Struct({ sessionID: Schema.String, root: Schema.String, waiting: Schema.Boolean });
export type Limit = typeof Limit.Type;

export const api = Rpc.define({
  id: "sessions",
  methods: {
    limited: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ roots: Schema.Array(Schema.String) })),
      output: Schema.toStandardSchemaV1(Schema.Array(Limit)),
    },
  },
  events: {},
});
