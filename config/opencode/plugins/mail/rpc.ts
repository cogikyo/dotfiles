import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { MAX_ROOT_IDS, RootID } from "../focus/rpc.ts";
import { kinds, Ledger } from "./mail.ts";

export const caps = {
  roots: MAX_ROOT_IDS,
  fieldRoots: 250,
  pairs: 400,
  conflicts: 200,
  unread: 256,
  preview: 50,
} as const;

const Roots = (max: number) => Schema.Array(RootID).check(Schema.isMaxLength(max), Schema.isUnique());
const FieldRoots = Roots(caps.fieldRoots);
const Whole = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const Window = Schema.Struct({ roots: FieldRoots, at: Whole });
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
  roots: FieldRoots,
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

const ReceiptID = Schema.String.check(Schema.isPattern(/^msg_[A-Za-z0-9_-]{1,60}$/u));
const Header = Schema.Struct({
  id: ReceiptID,
  from: Schema.String,
  sender: Schema.String,
  subject: Schema.String,
  kind: Schema.Literals([...kinds, "notice"]),
  urgent: Schema.Boolean,
  sent: Whole,
  state: Schema.Literals(["waiting", "moving", "uncertain"]),
});
export const Preview = Schema.Struct({
  total: Count,
  urgent: Count,
  letters: Schema.Array(Header).check(Schema.isMaxLength(caps.preview)),
  body: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(4000))),
});
export type Preview = typeof Preview.Type;

const Load = Schema.Struct({ sessionID: RootID, receipt: ReceiptID, notAfter: Whole });
export type Load = typeof Load.Type;
const Refusal = Schema.Literals([
  "mail_expired",
  "mail_gone",
  "mail_moving",
  "mail_uncertain",
  "mail_busy",
  "mail_decision",
  "mail_held",
  "mail_unsettled",
  "mail_control",
  "mail_notice",
  "mail_unready",
]);
export type Refusal = typeof Refusal.Type;
const Loaded = Schema.Union([
  Schema.Struct({ result: Schema.Literals(["admitted", "unknown"]) }),
  Schema.Struct({ result: Schema.Literal("refused"), reason: Refusal }),
]);
export type Loaded = typeof Loaded.Type;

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
    preview: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: RootID, receipt: Schema.optional(ReceiptID) })),
      output: Schema.toStandardSchemaV1(Preview),
      errors: { unavailable: empty },
    },
    load: {
      input: Schema.toStandardSchemaV1(Load, { parseOptions: { onExcessProperty: "error" } }),
      output: Schema.toStandardSchemaV1(Loaded),
    },
    status: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ rootIDs: Roots(caps.roots) })),
      output: Schema.toStandardSchemaV1(Status),
    },
  },
  events: { changed: { schema: empty } },
});
