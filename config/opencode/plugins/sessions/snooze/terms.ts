import { Schema } from "effect";
import { RootID as SessionID } from "../../focus/rpc.ts";

const RootID = SessionID.check(Schema.makeFilter((id) => !id.startsWith("ses_aut_")));
export const ID = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/u));
const commandID = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[a-zA-Z0-9._:-]{1,128}$/u));
export const Control = Schema.Struct({
  mode: Schema.Literals(["full", "release"]),
  generation: ID,
  release_root: Schema.optionalKey(RootID),
});
export type Control = typeof Control.Type;
const line = (length: number) =>
  Schema.Trimmed.check(
    Schema.isNonEmpty(),
    Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
    Schema.makeFilter((text) => text.isWellFormed() && Array.from(text).length <= length),
  );
const UTC = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u),
  Schema.makeFilter(
    (value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19),
  ),
);
const simple = [
  Schema.Struct({ kind: Schema.Literal("manual") }),
  Schema.Struct({ kind: Schema.Literal("time"), until: UTC }),
  Schema.Struct({ kind: Schema.Literal("qa"), qa_on: Schema.Literal("desk") }),
] as const;
const peer = { kind: Schema.Literal("blocked"), blocked_on: RootID, condition: line(500) };
export const Wake = Schema.Union([...simple, Schema.Struct({ ...peer, peer_rev: ID })]);
export type Wake = typeof Wake.Type;
export const Why = line(120);
const ref = { id: ID, revision: ID };
const member = Schema.Struct({ id: RootID, rev: ID });
const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;
const roots = Schema.Array(RootID).check(Schema.isMaxLength(1000), Schema.makeFilter(unique));
const members = Schema.Array(member).check(
  Schema.isBetweenLength(1, 1000),
  Schema.makeFilter((rows) => unique(rows.map(({ id }) => id))),
);
export const Proposal = Schema.Struct({
  members: roots.check(Schema.isMinLength(1)),
  why: Why,
  wake: Schema.Union([...simple, Schema.Struct(peer)]),
});
export type Proposal = typeof Proposal.Type;
const Action = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    replace: Schema.optionalKey(Schema.Struct(ref)),
    members,
    why: Why,
    wake: Wake,
  }),
  Schema.Struct({ action: Schema.Literal("confirm"), ...ref, members }),
  Schema.Struct({ action: Schema.Literal("dismiss"), ...ref }),
  Schema.Struct({ action: Schema.Literal("release"), ...ref, scope: Schema.Literals(["member", "group"]) }),
]);
export type Action = typeof Action.Type;
export const Command = Schema.Struct({ commandID, sessionID: RootID, at: Schema.Int, snooze: Action }).check(
  Schema.makeFilter(({ sessionID, snooze }) => {
    if (!("members" in snooze)) return true;
    const peer = snooze.action === "start" && snooze.wake.kind === "blocked" && snooze.wake.blocked_on;
    return snooze.members.some(({ id }) => id === sessionID) && !snooze.members.some(({ id }) => id === peer);
  }),
);
export type Command = typeof Command.Type;
export const Outcome = Schema.Literals(["done", "refused", "stale", "unknown"]);
export type Outcome = typeof Outcome.Type;
const result = Schema.toStandardSchemaV1(Schema.Struct({ outcome: Outcome }));
const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const group = { ...ref, members: roots.check(Schema.isMinLength(1)) };
export const Batch = Schema.Struct({
  groups: Schema.Array(Schema.Struct(ref)).check(
    Schema.isBetweenLength(1, 1000),
    Schema.makeFilter((rows) => unique(rows.map(({ id }) => id))),
  ),
});
export type Batch = typeof Batch.Type;
export const Report = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("done"),
    groups: Schema.Array(
      Schema.Struct({ ...group, owner_id: RootID, released: Schema.Literal(true), wake: Schema.Literal("pending") }),
    ),
    skipped: Schema.Array(
      Schema.Struct({ id: ID, reason: Schema.Literals(["partial", "proposed", "time", "qa", "blocked", "other"]) }),
    ),
  }),
  Schema.Struct({ outcome: Schema.Literals(["refused", "stale", "replay", "unknown"]) }),
]);
export type Report = typeof Report.Type;
const full = { ...group, owner_id: RootID, why: Why, wake: Wake };
const Group = Schema.Union([
  Schema.Struct({ ...full, phase: Schema.Literal("proposed") }),
  Schema.Struct({ ...full, phase: Schema.Literal("active"), since: UTC }),
  Schema.Struct({ ...group, phase: Schema.Literal("active"), partial: Schema.Literal(true) }),
]);
export type Group = typeof Group.Type;
const Root = Schema.Struct({
  id: RootID,
  rev: Schema.optionalKey(ID),
  out: Schema.optionalKey(Schema.Literals(["publish", "goal", "undo"])),
  ready: Schema.optionalKey(Schema.Literal(true)),
  recovery: Schema.optionalKey(Schema.Literals(["peer", "wake"])),
});
export type Root = typeof Root.Type;
export const Roster = Schema.Struct({
  mode: Control.fields.mode,
  at: Schema.Int,
  roots: Schema.Array(Root),
  groups: Schema.Array(Group),
});
export type Roster = typeof Roster.Type;
export const Snoozed = Schema.Struct({ ...Roster.fields, usage: Schema.Array(Schema.Struct(ref)) });
export const methods = {
  snoozes: {
    input: Schema.toStandardSchemaV1(Schema.Struct({ rootIDs: roots }), strict),
    output: Schema.toStandardSchemaV1(Roster),
  },
  snooze: { input: Schema.toStandardSchemaV1(Command, strict), output: result },
  snoozeReceipt: { input: Schema.toStandardSchemaV1(Schema.Struct({ commandID }), strict), output: result },
  snoozeAttention: {
    input: Schema.toStandardSchemaV1(Schema.Struct({}), strict),
    output: Schema.toStandardSchemaV1(
      Schema.Struct({ wake: Schema.Boolean, idle: Schema.optionalKey(Schema.Literal(true)) }),
    ),
  },
};

export const warning =
  "Approval records the plan. Work waits for release. Publish asks again for unused Go choices, even if you tap an old card after release.";
export function timing(wake: Wake, name: (id: string) => string) {
  switch (wake.kind) {
    case "manual":
      return "Later";
    case "qa":
      return "Desk QA";
    case "time":
      return wake.until;
    case "blocked":
      return `${name(wake.blocked_on)} · ${wake.condition}`;
  }
}
