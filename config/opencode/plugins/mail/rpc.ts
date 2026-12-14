import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { MAX_ROOT_IDS, RootID } from "../drive/rpc.ts";
import { Ledger } from "./mail.ts";

export const caps = { roots: MAX_ROOT_IDS, pairs: 400 } as const;

const Roots = Schema.Array(RootID).check(Schema.isMaxLength(caps.roots), Schema.isUnique());
const Whole = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const Pair = Schema.Struct({
  a: RootID,
  b: RootID,
  ab: Whole,
  ba: Whole,
  ab_at: Whole,
  ba_at: Whole,
  days: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
});
export type Pair = typeof Pair.Type;

export const Field = Schema.Struct({
  roots: Roots,
  pairs: Schema.Array(Pair).check(Schema.isMaxLength(caps.pairs)),
  truncated: Schema.Boolean,
});
export type Field = typeof Field.Type;

export const api = Rpc.define({
  id: "mail",
  methods: {
    ledger: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Ledger),
    },
    parked: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Schema.String)),
    },
    field: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ roots: Roots, at: Whole })),
      output: Schema.toStandardSchemaV1(Field),
    },
  },
  events: {},
});
