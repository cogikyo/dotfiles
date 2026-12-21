import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { RootID } from "../drive/rpc.ts";

export const ID = Schema.String.check(Schema.isPattern(/^q_[\w-]{8,60}$/u));
export const Receipt = Schema.String.check(Schema.isPattern(/^rel_[\w-]{8,60}$/u));
export const Revision = Schema.String.check(Schema.isPattern(/^[\w.:-]{1,128}$/u));
export const Label = Schema.String.check(
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ,.'’()+!?–—-]*$/u),
  Schema.makeFilter((text) => text === text.trim() && Buffer.byteLength(text) <= 120),
);
const reasons = ["checks", "hold", "review", "dependency", "unknown"] as const;
export const Wait = Schema.Literals(["ready", ...reasons]);
export const Needs = Schema.Array(ID).check(Schema.isMaxLength(63));
export const Release = Schema.Struct({ id: ID, session_id: RootID, label: Label });
export const Pending = Schema.Struct({
  ...Release.fields,
  wait: Wait,
  needs: Needs,
  skipped: Schema.optionalKey(Schema.Literals(reasons)),
});
export type Pending = typeof Pending.Type;

const Change = Schema.Struct({ release_id: Receipt, session_id: RootID, summary: Schema.NonEmptyString });
export const Snapshot = Schema.Struct({
  revision: Revision,
  observed_at: Schema.String,
  complete: Schema.Boolean,
  hidden: Schema.Int,
  coordinator_id: Schema.optionalKey(RootID),
  holder: Schema.optionalKey(Release),
  pending: Schema.Array(Pending).check(Schema.isMaxLength(64)),
  changes: Schema.Array(Change).check(Schema.isMaxLength(64)),
});
export type Snapshot = typeof Snapshot.Type;
export const Move = Schema.Struct({ revision: Revision, id: ID, before_id: Schema.NullOr(ID) });
export const Empty = Schema.Struct({}).check(
  Schema.makeFilter((value) => !Array.isArray(value) && !Object.keys(value).length),
);
export const List = Schema.NullOr(Snapshot);
const strict = { parseOptions: { onExcessProperty: "error" } } as const;
export const api = Rpc.define({
  id: "releases",
  events: {},
  methods: {
    list: { input: Schema.toStandardSchemaV1(Empty, strict), output: Schema.toStandardSchemaV1(List, strict) },
    move: {
      input: { "~standard": Schema.toStandardSchemaV1(Move, strict)["~standard"] },
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ status: Schema.Literals(["moved", "stale", "invalid", "unavailable"]) }),
      ),
    },
  },
});
