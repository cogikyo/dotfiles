import { Rpc } from "@opencode/schema/rpc";
import { Effect, Schema } from "effect";

export const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
export const Time = Schema.Finite.check(Schema.isBetween({ minimum: Date.UTC(2000, 0), maximum: Date.UTC(2100, 0) }));

const Period = Schema.Union([
  Schema.Literal("month"),
  Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 366 * 24 * 60 * 60_000, exclusiveMinimum: true })),
]);
export type Period = typeof Period.Type;
export const isPeriod = Schema.is(Period);

const Projection = Schema.Struct({
  basis: Schema.Literals(["recent", "reset", "drop"]),
  rate: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  span: Schema.Finite.check(Schema.isGreaterThan(0)),
  percent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  runOut: Schema.optional(Time),
});
export type Projection = typeof Projection.Type;

const Window = Schema.Struct({
  label: Schema.String,
  usedPercent: Schema.optional(Schema.Finite),
  resetAt: Schema.optional(Schema.String),
  period: Schema.optional(Period),
  units: Schema.optional(Schema.Struct({ balance: Schema.Finite, rate: Schema.Finite })),
  projection: Schema.optional(Projection),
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
