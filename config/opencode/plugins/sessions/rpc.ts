import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { RootID } from "../focus/rpc.ts";
import { alnum, MAX_CHARS, MAX_WORDS, tokens } from "../retitle/case.ts";
import { fits } from "./park.ts";
import { Assignment } from "./roles.ts";
import { methods } from "./snooze/terms.ts";
import { split } from "./tags.ts";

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

export const filtered = "provider.content-filter";

export const Limit = Schema.Struct({ sessionID: Schema.String, root: Schema.String, waiting: Schema.Boolean });
export type Limit = typeof Limit.Type;

const Wait = Schema.Struct({ id: RootID, on: RootID });
export type Wait = typeof Wait.Type;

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

const model = {
  providerID: Schema.String,
  modelID: Schema.String,
  variant: Schema.optional(Schema.String),
};

export const Choice = Schema.Struct({
  ...model,
  sessionID: Schema.String,
  expectedRevision: Schema.optional(Schema.String),
});

const Next = Schema.Struct({ ...model, revision: Schema.String.check(Schema.isUUID(4)) });
const Active = Schema.Struct({
  active: Schema.Literal(true),
  ...Next.fields,
  next: Schema.Record(Schema.String, Next),
});
export const Apply = Schema.Struct({ ...Next.fields, expectedRevision: Schema.String });

const refused = Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String }));
const unchanged = Schema.Struct({ sessionID: Schema.String, stopped: Schema.optionalKey(Schema.Literal(true)) });
export const stoppedPark = Schema.is(
  Schema.Struct({ type: Schema.Literal("stale"), data: Schema.Struct({ stopped: Schema.Literal(true) }) }),
);
const refusals = { stale: refused, child_session: refused, refusals: refused };
export const refusal = Schema.is(Schema.Struct({ type: Schema.Literals(["stale", "child_session", "refusals"]) }));
const rejected = Schema.toStandardSchemaV1(Schema.Struct({}));

const Fill = Schema.Struct({ tokens: Schema.Finite, limit: Schema.optional(Schema.Finite) });

const most = 200;

export const busiest = 16;

export const ProviderID = Schema.String.check(Schema.isPattern(/^[a-z0-9._-]{1,64}$/u));

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const USD = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const revision = Next.fields.revision;
export const CommandID = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._:-]{1,128}$/u));
export const SwitchRole = Schema.Literals(["owner", "coordinator", "task", "ongoing", "unassigned"]);
export type SwitchRole = typeof SwitchRole.Type;
export const Scope = Schema.Literals(["owner", "coordinator", "task", "ongoing", "all"]);
export const Member = Schema.Struct({
  sessionID: RootID,
  expectedRevision: revision,
  role: SwitchRole,
  allowPM: Schema.optional(Schema.Boolean),
});
const pair = { ...model, variant: Schema.String };
const forNew = Schema.Array(SwitchRole).check(Schema.makeFilter((roles) => new Set(roles).size === roles.length));
export const Batch = Schema.Struct({
  commandID: CommandID,
  defaultRevision: revision,
  switchRevision: revision,
  ...pair,
  scope: Scope,
  sessions: Schema.Array(Member).check(
    Schema.isMaxLength(256),
    Schema.makeFilter((rows) => new Set(rows.map((row) => row.sessionID)).size === rows.length),
  ),
  forNew: Schema.optional(forNew),
  returnAfter: Schema.optional(Schema.Literals(["1h", "6h", "1d"])),
}).check(
  Schema.makeFilter(
    ({ sessions, scope, forNew }) =>
      scope === "all" || (sessions.every(({ role }) => role === scope) && !forNew?.some((role) => role !== scope)),
  ),
);
export type Batch = typeof Batch.Type;
export const Undo = Schema.Struct({ commandID: CommandID, switchID: CommandID });
export type Undo = typeof Undo.Type;
export const Phase = Schema.Literals(["applying", "active", "undoing", "undone"]);
const record = Schema.Struct({
  ...pair,
  id: CommandID,
  scope: Scope,
  forNew,
  phase: Phase,
  at: Count,
  returnAt: Schema.optional(Count),
  pending: Count,
  moved: Count,
  waiting: Count,
  superseded: Count,
  skipped: Schema.Struct({ changed: Count, gone: Count, pm: Count, unavailable: Count }),
});
const placement = Schema.Struct({
  revision,
  switch: Schema.optional(CommandID),
  held: Schema.optional(Schema.Literals(["busy", "undo"])),
});
const Switches = Schema.Struct({
  defaultRevision: revision,
  revision,
  waitFor: Schema.Array(Schema.Struct(pair)),
  records: Schema.Array(record),
  next: Schema.Record(Schema.String, placement),
});
export type Switches = typeof Switches.Type;
const done = Schema.toStandardSchemaV1(Schema.Struct({ done: Schema.Literal(true) }));
const switchErrors = {
  default_changed: rejected,
  switches_changed: rejected,
  model_unavailable: rejected,
  variant_unavailable: rejected,
  provider_refused: rejected,
  nothing_to_switch: rejected,
  history_full: rejected,
  not_undoable: rejected,
};

export const Stop = Schema.Struct({ root: Schema.String, since: Schema.Finite, returned: Count });
export type Stop = typeof Stop.Type;

const Tokens = Schema.Struct({
  input_tokens: Count,
  output_tokens: Count,
  reasoning_tokens: Count,
  cache_read_tokens: Count,
  cache_write_tokens: Count,
});
export type Tokens = typeof Tokens.Type;

const Hour = Schema.Struct({ ...Tokens.fields, estimate_usd: USD, unpriced_tokens: Count });
const Totals = Schema.Struct({ ...Hour.fields, sessions: Count, subagents: Count, steps: Count, cost_usd: USD });
const Usage = Schema.Struct({ provider_id: ProviderID, ...Totals.fields });

export const ProviderStats = Schema.Struct({
  observed_at: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)),
  roots: Schema.Struct({ open: Count, closed: Count }),
  hourly: Schema.Array(Hour).check(Schema.isBetweenLength(24, 24)),
  windows: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      hours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
      totals: Totals,
      providers: Schema.Array(Usage).check(Schema.isMaxLength(busiest)),
    }),
  ).check(Schema.isMaxLength(3)),
});
export type ProviderStats = typeof ProviderStats.Type;

export const Reach = Schema.Struct({
  counted_at: ProviderStats.fields.observed_at,
  folders: Schema.Array(Schema.String),
  groups: Schema.Array(Schema.Struct({ from: Count, to: Schema.Array(Count), sessions: Count })),
});
export type Reach = typeof Reach.Type;

export const modelLimit = 24;
const Timeline = Schema.optional(Schema.Array(Count).check(Schema.isMaxLength(32)));
const DashboardModel = Schema.Struct({
  provider_id: ProviderID,
  model_id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/u)),
  ...Hour.fields,
  series: Timeline,
  missed: Timeline,
  read: Timeline,
  micro_usd: Timeline,
});

export const Dashboard = Schema.Struct({
  observed_at: ProviderStats.fields.observed_at,
  windows: Schema.Array(
    Schema.Struct({
      period: Schema.Literals(["hour", "1h", "8h", "24h", "7d", "30d"]),
      sessions: Count,
      subagents: Count,
      steps: Count,
      timed: Count,
      untimed_steps: Count,
      median_ms: Count,
      models: Schema.optional(Schema.Array(DashboardModel).check(Schema.isMaxLength(modelLimit))),
      bins: Schema.Array(
        Schema.Struct({
          ...Hour.fields,
          assistant_ms: Count,
          unreported_steps: Count,
          deferred_steps: Count,
          sessions: Schema.optional(Count),
          subagents: Schema.optional(Count),
        }),
      ).check(Schema.isMaxLength(32)),
    }),
  ).check(Schema.isBetweenLength(6, 6)),
});
export type Dashboard = typeof Dashboard.Type;

const Series = Schema.Array(Count);
const Rate = Schema.Struct({ k: Series, n: Series, out: Count });
const Duration = Schema.Struct({
  n: Series,
  mid: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  median: Schema.optional(Count),
  out: Count,
});
const phases = <S extends Schema.Constraint>(phase: S) =>
  Schema.Struct({ now: Schema.optional(phase), prev: Schema.optional(phase) });
const rate = phases(Rate);
const Metrics = Schema.Struct({
  star: rate,
  workflow: rate,
  done: rate,
  repair: rate,
  turnaround: phases(Duration),
  idle: rate,
});
export const Kpis = Schema.Struct({
  version: Schema.Literal(1),
  observed_at: Schema.String,
  since: Schema.Record(Schema.Literals(["star", "workflow", "done", "repair", "turnaround", "idle"]), Schema.String),
  windows: Schema.Array(Schema.Struct({ period: Schema.Literals(["8h", "24h", "7d", "30d"]), kpis: Metrics })),
});
export type Kpis = typeof Kpis.Type;

const Change = Schema.Struct({
  sessionID: RootID,
  title: Schema.optional(Schema.String),
  current: Schema.NullOr(Assignment),
  next: Schema.NullOr(Assignment),
});
export type Change = typeof Change.Type;

const Saved = Schema.Literals(["saved", "stale", "unconfirmed"]);
export type Saved = typeof Saved.Type;

const menu = [
  "manual",
  "time",
  "soak",
  "blocked",
  "check",
  "custom",
  "work",
  "personal",
  "backburner",
  "qa-desk",
  "qa-phone",
  "review",
  "usage",
] as const;
export type Menu = (typeof menu)[number];

const detailed: ReadonlySet<Menu> = new Set(["time", "soak", "blocked", "check", "custom", "review", "usage"]);

const Field = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.makeFilter((text) => fits(text) || "Use at most 32 KiB."),
);

const Request = Schema.Struct({
  sessionID: RootID,
  kind: Schema.Literals(menu),
  detail: Schema.optional(Field),
  note: Schema.optional(Field),
  at: Schema.Int.check(Schema.isGreaterThan(0)),
}).check(
  Schema.makeFilter(
    ({ kind, detail }) =>
      detailed.has(kind) === (detail !== undefined) || `${kind} ${detailed.has(kind) ? "needs" : "takes no"} detail`,
  ),
);
export type Request = typeof Request.Type;

const Routed = Schema.Union([
  Schema.Struct({ route: Schema.Literals(["parked", "proposed"]) }),
  Schema.Struct({ route: Schema.Literal("queued"), messageID: Schema.String }),
]);
export type Routed = typeof Routed.Type;

const Unpark = Schema.Struct({ sessionID: RootID, parkedAt: Schema.Finite });
export type Unpark = typeof Unpark.Type;

export function titleIssue(title: string) {
  const words = tokens(title).filter(alnum).length;
  if (title !== tokens(title).join(" ") || /\p{Cc}/u.test(title)) return "a title is one line with single spaces";
  if (words < 1 || words > MAX_WORDS) return `a title has 1 to ${MAX_WORDS} words`;
  if (title.length > MAX_CHARS) return `a title has at most ${MAX_CHARS} characters`;
  if (split(title).prefix) return "a title takes no tag";
}

const Title = Schema.String.check(Schema.makeFilter((title) => titleIssue(title) ?? true));

const Rename = Schema.Struct({ sessionID: RootID, expected: Schema.String, title: Title });
export type Rename = typeof Rename.Type;

/** The host's own cursor format, so a reader can finish a walk on `GET /api/session/{id}/message`. */
export const Cursor = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({ id: Schema.String, order: Schema.Literal("desc"), direction: Schema.Literal("next") }),
    ),
  ),
);

const Read = Schema.Struct({
  sessionID: Schema.String,
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: most })),
  cursor: Schema.optional(Cursor),
  steps: Schema.optional(Schema.Boolean),
});
export type Read = typeof Read.Type;

const Page = Schema.Struct({
  data: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  cursor: Schema.Struct({ next: Schema.optional(Schema.String) }),
});
export type Page = typeof Page.Type;

export const api = Rpc.define({
  id: "sessions",
  methods: {
    ...methods,
    setRole: {
      input: Schema.toStandardSchemaV1(Change),
      output: Schema.toStandardSchemaV1(Saved),
    },
    limited: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ roots: Schema.Array(Schema.String) })),
      output: Schema.toStandardSchemaV1(Schema.Array(Limit)),
    },
    stops: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ roots: Schema.Array(Schema.String) })),
      output: Schema.toStandardSchemaV1(Schema.Array(Stop)),
    },
    aside: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ roots: Schema.Array(Schema.String) })),
      output: Schema.toStandardSchemaV1(Schema.Array(Schema.String)),
    },
    opening: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ root: Schema.String, idle: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.NullOr(Schema.Boolean)),
    },
    waits: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Wait).check(Schema.isMaxLength(1000))),
    },
    models: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Pick)),
    },
    modelSwitches: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ roots: Schema.optional(Schema.Array(RootID)), switchID: Schema.optional(CommandID) }),
      ),
      output: Schema.toStandardSchemaV1(Schema.NullOr(Switches)),
    },
    switchModels: {
      input: Schema.toStandardSchemaV1(Batch),
      output: done,
      errors: switchErrors,
    },
    undoModels: {
      input: Schema.toStandardSchemaV1(Undo),
      output: done,
      errors: switchErrors,
    },
    catalog: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Entry)),
    },
    orchestratorDefault: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ roots: Schema.Array(Schema.String) })),
      output: Schema.toStandardSchemaV1(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ active: Schema.Literal(false) }),
            Schema.Struct({ ...Active.fields, account: Schema.optional(Schema.String) }),
          ]),
        ),
      ),
    },
    setOrchestratorDefault: {
      input: Schema.toStandardSchemaV1(Apply),
      output: Schema.toStandardSchemaV1(Active),
      errors: {
        stale: rejected,
        unsupported: rejected,
        provider_refused: rejected,
        model_unavailable: rejected,
        variant_unavailable: rejected,
      },
    },
    setModel: {
      input: Schema.toStandardSchemaV1(Choice),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optional(Schema.String) }),
      ),
      errors: {
        stale: refused,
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
    messages: {
      input: Schema.toStandardSchemaV1(Read),
      output: Schema.toStandardSchemaV1(Page),
      errors: { missing: refused, refusals: refused },
    },
    providerStats: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(ProviderStats),
    },
    reach: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Reach),
      errors: { unavailable: rejected },
    },
    dashboard: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Dashboard),
    },
    kpis: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Kpis),
      errors: { unavailable: rejected },
    },
    park: {
      input: Schema.toStandardSchemaV1(Request),
      output: Schema.toStandardSchemaV1(Routed),
      errors: refusals,
    },
    unpark: {
      input: Schema.toStandardSchemaV1(Unpark),
      output: Schema.toStandardSchemaV1(Schema.Struct({ held: Schema.Boolean })),
      errors: { ...refusals, stale: Schema.toStandardSchemaV1(unchanged) },
    },
    setTitle: {
      input: Schema.toStandardSchemaV1(Rename),
      output: Schema.toStandardSchemaV1(Schema.Struct({ title: Schema.String })),
      errors: { stale: refused, child_session: refused, refusals: refused, invalid: refused },
    },
  },
  events: { snoozesChanged: { schema: Schema.toStandardSchemaV1(Schema.Struct({})) } },
});
