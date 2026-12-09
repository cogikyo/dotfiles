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

const Pick = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
  label: Schema.String,
  variant: Schema.String,
  variants: Schema.Array(Schema.String),
});

const Entry = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
  name: Schema.String,
  variants: Schema.Array(Schema.String),
});

export const Choice = Schema.Struct({
  sessionID: Schema.String,
  providerID: Schema.String,
  modelID: Schema.String,
  variant: Schema.optional(Schema.String),
});

const refused = Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String }));

const Fill = Schema.Struct({ tokens: Schema.Finite, limit: Schema.optional(Schema.Finite) });

const most = 200;

export const api = Rpc.define({
  id: "sessions",
  methods: {
    limited: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ roots: Schema.Array(Schema.String) })),
      output: Schema.toStandardSchemaV1(Schema.Array(Limit)),
    },
    models: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Pick)),
    },
    catalog: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Entry)),
    },
    setModel: {
      input: Schema.toStandardSchemaV1(Choice),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optional(Schema.String) }),
      ),
      errors: {
        child_session: refused,
        refusals: refused,
        model_unavailable: refused,
        variant_unavailable: refused,
      },
    },
    context: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ roots: Schema.Array(Schema.String).check(Schema.isMaxLength(most)) }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Record(Schema.String, Fill)),
    },
  },
  events: {},
});
