import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { MAX_ROOT_IDS, RootID } from "../drive/rpc.ts";
import { Ledger } from "./mail.ts";

export const caps = { roots: MAX_ROOT_IDS, pairs: 400, conflicts: 200, unread: 256 } as const;

const Roots = Schema.Array(RootID).check(Schema.isMaxLength(caps.roots), Schema.isUnique());
const Whole = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const Window = Schema.Struct({ roots: Roots, at: Whole });
export type Window = typeof Window.Type;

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

export const FormID = Schema.String.check(Schema.isPattern(/^frm_[A-Za-z0-9]{1,60}$/u));
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: caps.unread }));
export const Status = Schema.Struct({
  counts: Schema.Array(
    Schema.Struct({ sessionID: RootID, unread: Count, urgent: Count }).check(
      Schema.makeFilter(({ unread, urgent }) => urgent <= unread),
    ),
  ).check(Schema.isMaxLength(caps.roots)),
  conflicts: Schema.Array(Schema.Struct({ sessionID: RootID, formID: FormID })).check(
    Schema.isMaxLength(caps.conflicts),
  ),
});
export type Status = typeof Status.Type;
const empty = Schema.toStandardSchemaV1(Schema.Struct({}));

export const api = Rpc.define({
  id: "mail",
  methods: {
    field: {
      input: Schema.toStandardSchemaV1(Window),
      output: Schema.toStandardSchemaV1(Field),
      errors: { unavailable: empty },
    },
    ledger: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Ledger),
    },
    parked: {
      input: empty,
      output: Schema.toStandardSchemaV1(Schema.Array(Schema.String)),
    },
    status: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ rootIDs: Roots })),
      output: Schema.toStandardSchemaV1(Status),
    },
  },
  events: { changed: { schema: empty } },
});
