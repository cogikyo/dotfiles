import { Schema } from "effect";

const Manual = Schema.Struct({ kind: Schema.Literal("manual") });
const Time = Schema.Struct({ kind: Schema.Literal("time"), at: Schema.Finite });
const Soak = Schema.Struct({ kind: Schema.Literal("soak"), at: Schema.Finite });
const Usage = Schema.Struct({ kind: Schema.Literal("usage"), provider: Schema.String });
const Council = Schema.Struct({ kind: Schema.Literal("council"), seats: Schema.mutable(Schema.Array(Schema.String)) });
const Blocked = Schema.Struct({ kind: Schema.Literal("blocked"), on: Schema.String });
const Qa = Schema.Struct({ kind: Schema.Literal("qa"), on: Schema.Literals(["desk", "phone"]) });
const Check = Schema.Struct({
  kind: Schema.Literal("check"),
  command: Schema.String,
  cwd: Schema.optional(Schema.String),
});
const Dependency = Schema.Struct({ kind: Schema.Literal("dependency"), on: Schema.String });
const Work = Schema.Struct({ kind: Schema.Literal("work") });
const Personal = Schema.Struct({ kind: Schema.Literal("personal") });
const Backburner = Schema.Struct({ kind: Schema.Literal("backburner") });

export const kinds = [
  "manual",
  "time",
  "soak",
  "usage",
  "council",
  "blocked",
  "qa",
  "check",
  "dependency",
  "work",
  "personal",
  "backburner",
] as const;

export const Wake = Schema.Union([
  Manual,
  Time,
  Soak,
  Usage,
  Council,
  Blocked,
  Qa,
  Check,
  Dependency,
  Work,
  Personal,
  Backburner,
]);
export type Wake = typeof Wake.Type;

export const tone = {
  manual: "brightBlue",
  time: "yellow",
  soak: "blue",
  usage: "green",
  council: "magenta",
  blocked: "red",
  qa: "sky",
  check: "orange",
  dependency: "pink",
  work: "brightYellow",
  personal: "brightGreen",
  backburner: "muted",
} as const satisfies Record<Wake["kind"], string>;

const glyphs: Record<Wake["kind"], string> = {
  manual: "\u{f03e6}",
  time: "\u{f0150}",
  soak: "\u{f051f}",
  usage: "\u{f029a}",
  council: "\u{f0849}",
  blocked: "\u{f479}",
  qa: "\u{f0379}",
  check: "\u{f018d}",
  dependency: "\u{f0dd6}",
  work: "\u{f491}",
  personal: "\u{f46d}",
  backburner: "\u{f1a1b}",
};

export const glyph = (wake: Wake) => (wake.kind === "qa" && wake.on === "phone" ? "\u{f42c}" : glyphs[wake.kind]);

const At = Schema.Union([Schema.Finite, Schema.String]);

export const Asked = Schema.Union([
  Manual,
  Schema.Struct({ kind: Schema.Literal("time"), at: At }),
  Schema.Struct({ kind: Schema.Literal("soak"), at: At }),
  Usage,
  Council,
  Blocked,
  Qa,
  Check,
  Dependency,
  Work,
  Personal,
  Backburner,
]);

export const Park = Schema.Struct({
  why: Schema.String,
  next: Schema.String,
  wake: Wake,
  resume: Schema.Boolean,
  at: Schema.Finite,
  by: Schema.String,
});
export type Park = typeof Park.Type;

const valid = Schema.is(Park);

export function parked(metadata?: Readonly<Record<string, unknown>> | null): Park | undefined {
  const park = metadata?.park;
  return valid(park) ? park : undefined;
}

const DAY = 24 * 60 * 60_000;

export function when(at: number, now = Date.now()) {
  const soon = Math.abs(at - now) < 6 * DAY;
  return new Date(at).toLocaleString("en-US", {
    ...(soon ? { weekday: "short" } : { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export function label(wake: Wake, peer?: string) {
  switch (wake.kind) {
    case "manual":
      return "manual";
    case "time":
      return `until ${when(wake.at)}`;
    case "soak":
      return `soak · until ${when(wake.at)}`;
    case "usage":
      return `usage · ${wake.provider}`;
    case "council":
      return "council";
    case "blocked":
      return `blocked · ${peer ?? wake.on}`;
    case "qa":
      return `qa · ${wake.on}`;
    case "check":
      return "check";
    case "dependency":
      return `dependency · ${wake.on}`;
    case "work":
    case "personal":
    case "backburner":
      return wake.kind;
  }
}

function wakes(wake: Wake) {
  switch (wake.kind) {
    case "manual":
      return "Cullyn's word";
    case "time":
      return when(wake.at);
    case "soak":
      return `${when(wake.at)}, once the data has soaked`;
    case "usage":
      return `${wake.provider} headroom`;
    case "council":
      return `headroom on ${wake.seats.join(", ")}`;
    case "blocked":
      return `mail from ${wake.on}`;
    case "qa":
      return wake.on === "phone" ? "you on the phone" : "you at the desk";
    case "check":
      return `\`${wake.command}\` passing`;
    case "dependency":
      return `confirmation: ${wake.on}`;
    case "work":
      return "Cullyn saying he's back on paid work";
    case "personal":
      return "Cullyn saying he's on personal time";
    case "backburner":
      return "related active work worth doing alongside it";
  }
}

export const line = (park: Park) =>
  `Parked: ${park.why} · wakes on ${wakes(park.wake)} · next: ${park.next}. Stay parked; handle mail without resuming the work.`;
