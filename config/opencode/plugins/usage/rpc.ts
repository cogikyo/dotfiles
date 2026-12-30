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

const Units = Schema.Struct({
  balance: Schema.Finite,
  rate: Schema.Finite,
  total: Schema.optional(Schema.Finite),
}).check(Schema.makeFilter(({ balance, total }) => total === undefined || (total > 0 && total >= balance)));
export type Units = typeof Units.Type;

const Window = Schema.Struct({
  label: Schema.String,
  usedPercent: Schema.optional(Schema.Finite),
  resetAt: Schema.optional(Schema.String),
  period: Schema.optional(Period),
  units: Schema.optional(Units),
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

export const FreeOutcome = Schema.Struct({
  providerID: Schema.NonEmptyString,
  modelID: Schema.NonEmptyString,
  at: Time,
  resetAt: Schema.optional(Time),
});
export type FreeOutcome = typeof FreeOutcome.Type;

export const Free = Schema.Record(Schema.String, FreeOutcome);
export type Free = typeof Free.Type;

export const ACTIVITY_BINS = 8;
const Tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Bins = Schema.Array(Schema.NullOr(Tokens)).check(
  Schema.isMinLength(ACTIVITY_BINS),
  Schema.isMaxLength(ACTIVITY_BINS),
);
export const Activity = Schema.Struct({
  at: Time,
  routes: Schema.Record(Schema.String, Bins),
});
export type Activity = typeof Activity.Type;

export const Snapshot = Schema.Struct({
  providers: Schema.Array(Usage),
  overclock: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  free: Schema.optional(Free),
  activity: Schema.optional(Activity),
});
export type Snapshot = typeof Snapshot.Type;

const IsoTime = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
);
const ProviderID = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const ProviderLabel = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const WindowLabel = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,8}$/));
const ResetNote = Schema.String.check(Schema.isPattern(/^unread(?:: [a-z0-9_-]{1,32})?$/));
const NonNegativeMS = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveMS = Schema.Finite.check(Schema.isGreaterThan(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const StatusIssue = Schema.Literals([
  "missing",
  "unreadable",
  "malformed",
  "error",
  "stale",
  "unknown",
  "inactive",
]);
export type StatusIssue = typeof StatusIssue.Type;

export const StatusProjection = Schema.Struct({
  basis: Schema.Literals(["recent", "reset", "drop"]),
  rate: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  spanMS: PositiveMS,
  percent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  runOutAt: Schema.optional(IsoTime),
  verdict: Schema.Literals(["out", "track", "spare"]),
});
export type StatusProjection = typeof StatusProjection.Type;

export const StatusWindow = Schema.Struct({
  label: WindowLabel,
  current: Schema.Boolean,
  postReset: Schema.Boolean,
  usedPercent: Schema.optional(Percent),
  resetAt: Schema.optional(IsoTime),
  period: Schema.optional(Period),
  units: Schema.optional(Units),
  projection: Schema.optional(StatusProjection),
});
export type StatusWindow = typeof StatusWindow.Type;

export const StatusHeldReset = Schema.Struct({
  kind: Schema.Literals(["full", "fable"]),
  count: PositiveInt,
  expiresAt: Schema.optional(IsoTime),
});
export type StatusHeldReset = typeof StatusHeldReset.Type;

export const StatusResets = Schema.Struct({
  held: Schema.Array(StatusHeldReset).check(Schema.isMaxLength(32)),
  fetchedAt: Schema.optional(IsoTime),
  note: Schema.optional(ResetNote),
});
export type StatusResets = typeof StatusResets.Type;

export const StatusOverclock = Schema.Struct({
  on: Schema.Boolean,
  source: Schema.Literals(["auto", "manual", "none"]),
  until: Schema.optional(IsoTime),
  auto: Schema.optional(StatusHeldReset),
});
export type StatusOverclock = typeof StatusOverclock.Type;

export const StatusProvider = Schema.Struct({
  id: ProviderID,
  label: ProviderLabel,
  host: Schema.optional(ProviderID),
  fresh: Schema.Boolean,
  issue: Schema.optional(StatusIssue),
  fetchedAt: Schema.optional(IsoTime),
  ageMS: Schema.optional(NonNegativeMS),
  staleAfterMS: PositiveMS,
  staleAt: Schema.optional(IsoTime),
  windows: Schema.Array(StatusWindow).check(Schema.isMaxLength(12)),
  resets: Schema.optional(StatusResets),
  overclock: Schema.optional(StatusOverclock),
});
export type StatusProvider = typeof StatusProvider.Type;

const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9._-]{1,64}$/));
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const Revision = Schema.String.check(Schema.isPattern(new RegExp(`^${uuid}$`)));
const Effective = Schema.String.check(Schema.isPattern(new RegExp(`^(?:initial|(?:expired-)?${uuid})$`)));
const Pick = Schema.Struct({
  provider_id: Schema.Literals(["claude", "openai", "agy"]),
  model_id: Slug,
  variant: Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,32}$/)),
});
const scope = Schema.Literals(["builds", "reviews", "workflows", "all"]);
const until = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
  Schema.makeFilter(
    (text) => Number.isFinite(Date.parse(text)) && new Date(text).toISOString() === text.replace("Z", ".000Z"),
  ),
);
const Note = Schema.Union([
  Schema.Struct({ scope, until, pick: Pick }),
  Schema.Struct({
    scope,
    until,
    text: Schema.String.check(
      Schema.makeFilter(
        (text) =>
          text.isWellFormed() &&
          Buffer.byteLength(text) <= 512 &&
          !/^[\p{White_Space}]*$|[\p{Cc}\u2028\u2029]/u.test(text),
      ),
    ),
  }),
]);
export type Note = typeof Note.Type;
export const SavedRouting = Schema.Struct({ revision: Revision, note: Schema.optionalKey(Note) });
const Routing = Schema.Struct({ revision: Effective, note: Schema.optionalKey(Note) }).check(
  Schema.makeFilter(({ revision, note }) => !note || Schema.is(Revision)(revision)),
);
export type Routing = typeof Routing.Type;
export const UpdateRouting = Schema.Struct({
  revision: Revision,
  routing: Schema.Union([
    Schema.Struct({ expected_revision: Effective, note: Note }),
    Schema.Struct({ expected_revision: Revision, clear: Schema.Literal(true) }),
  ]),
});

export const Status = Schema.Struct({
  observedAt: IsoTime,
  providers: Schema.Array(StatusProvider).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  routing: Schema.optionalKey(Routing),
});
export type Status = typeof Status.Type;

export const MAX_FREE_ROUTES = 32;
const Short = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16));

export const FreeRoute = Schema.Struct({
  providerID: Slug,
  modelID: Slug,
  alias: Short,
  route: Short,
  eligible: Schema.Boolean,
  resetAt: Schema.optional(IsoTime),
  bins: Schema.optional(Bins),
});
export type FreeRoute = typeof FreeRoute.Type;

export const FreeStatus = Schema.Struct({
  observedAt: IsoTime,
  activityAt: Schema.optional(IsoTime),
  routes: Schema.Array(FreeRoute).check(Schema.isMaxLength(MAX_FREE_ROUTES)),
});
export type FreeStatus = typeof FreeStatus.Type;

export const UnsupportedTarget = Schema.Struct({
  providerID: ProviderID,
});
export type UnsupportedTarget = typeof UnsupportedTarget.Type;

const snapshot = Schema.toStandardSchemaV1(Snapshot);
const status = Schema.toStandardSchemaV1(Status, { parseOptions: { onExcessProperty: "error" } });
const unsupportedTarget = Schema.toStandardSchemaV1(UnsupportedTarget);
const refused = Schema.toStandardSchemaV1(Schema.Struct({}));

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
    status: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: status,
    },
    setOverclock: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ providerID: ProviderID, on: Schema.Boolean })),
      output: status,
      errors: { unsupported_target: unsupportedTarget },
    },
    setRouting: {
      input: Schema.toStandardSchemaV1(Schema.Unknown),
      output: Schema.toStandardSchemaV1(Schema.Struct({ revision: Revision })),
      errors: { stale_revision: refused, expired: refused, invalid_routing: refused },
    },
    free: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(FreeStatus),
    },
  },
  events: { updated: { schema: snapshot } },
});
