import { Rpc } from "@opencode/schema/rpc";
import { Effect, Schema } from "effect";

const Window = Schema.Struct({
  label: Schema.String,
  usedPercent: Schema.optional(Schema.Finite),
  resetAt: Schema.optional(Schema.String),
  units: Schema.optional(Schema.Struct({ balance: Schema.Finite, rate: Schema.Finite })),
});

const Held = Schema.Struct({
  kind: Schema.Literals(["full", "fable"]),
  count: Schema.Int,
  expiresAt: Schema.optional(Schema.String),
});

const Resets = Schema.Struct({
  held: Schema.mutable(Schema.Array(Held)),
  fetchedAt: Schema.optional(Schema.Finite),
  note: Schema.optional(Schema.String),
});

export const Usage = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  windows: Schema.mutable(Schema.Array(Window)),
  resets: Schema.optional(Resets),
  note: Schema.optional(Schema.String),
  noteKind: Schema.optional(Schema.Literals(["info", "warn", "error"])),
  placeholders: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
});

export const Snapshot = Schema.Struct({
  providers: Schema.Array(Usage),
  overclock: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export type Snapshot = typeof Snapshot.Type;

const snapshot = Schema.toStandardSchemaV1(Snapshot);

export const Definition = Rpc.define({
  id: "usage",
  methods: {
    list: { input: Schema.toStandardSchemaV1(Schema.Struct({})), output: snapshot },
    refresh: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ providerID: Schema.optional(Schema.String) })),
      output: snapshot,
    },
    overclock: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ providerID: Schema.String })),
      output: snapshot,
    },
  },
  events: { updated: { schema: snapshot } },
});
