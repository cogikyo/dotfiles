import { Schema } from "effect";
import { Name } from "../commons/policy.ts";

const Manual = Schema.Struct({ kind: Schema.Literal("manual") });
const Wait = Schema.Struct({
  kind: Schema.Literal("wait"),
  at: Schema.optionalKey(Schema.Finite),
  timer: Schema.optionalKey(Schema.String),
  offerAt: Schema.optionalKey(Schema.Finite),
  lapses: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(Schema.makeFilter(({ at, timer }) => (at === undefined) === (timer === undefined)));
const alarm = { at: Schema.Finite, timer: Schema.optional(Schema.String) };
const Time = Schema.Struct({ kind: Schema.Literal("time"), ...alarm });
const Soak = Schema.Struct({ kind: Schema.Literal("soak"), ...alarm });
const Usage = Schema.Struct({ kind: Schema.Literal("usage"), provider: Schema.String });
const Blocking = { kind: Schema.Literal("blocked"), on: Schema.String };
const Blocked = Schema.Struct({
  ...Blocking,
  condition: Schema.optional(Schema.String),
  request: Schema.optional(Schema.String),
});
const Qa = Schema.Struct({ kind: Schema.Literal("qa"), on: Schema.Literals(["desk", "phone"]) });
const Check = Schema.Struct({
  kind: Schema.Literal("check"),
  command: Schema.String,
  cwd: Schema.optional(Schema.String),
});
const Dependency = Schema.Struct({
  kind: Schema.Literal("dependency"),
  on: Schema.String,
  automation: Schema.optional(Schema.String),
  human: Schema.optional(Schema.Literal(true)),
});
const Review = Schema.Struct({ kind: Schema.Literal("review"), on: Schema.String });
const Work = Schema.Struct({ kind: Schema.Literal("work") });
const Personal = Schema.Struct({ kind: Schema.Literal("personal") });
const Backburner = Schema.Struct({ kind: Schema.Literal("backburner") });

export const kinds = [
  "manual",
  "wait",
  "time",
  "soak",
  "usage",
  "blocked",
  "qa",
  "check",
  "dependency",
  "review",
  "work",
  "personal",
  "backburner",
] as const;

export const Wake = Schema.Union([
  Manual,
  Wait,
  Time,
  Soak,
  Usage,
  Blocked,
  Qa,
  Check,
  Dependency,
  Review,
  Work,
  Personal,
  Backburner,
]);
export type Wake = typeof Wake.Type;

export const tone = {
  manual: "brightBlue",
  wait: "yellow",
  time: "yellow",
  soak: "blue",
  usage: "green",
  blocked: "rose",
  qa: "sky",
  check: "orange",
  dependency: "pink",
  review: "scarlet",
  work: "brightYellow",
  personal: "brightGreen",
  backburner: "muted",
} as const satisfies Record<Wake["kind"], string>;

const glyphs: Record<Wake["kind"], string> = {
  manual: "\u{f03e6}",
  wait: "\u{f0150}",
  time: "\u{f0150}",
  soak: "\u{f051f}",
  usage: "\u{f029a}",
  blocked: "\u{f479}",
  qa: "\u{f0379}",
  check: "\u{f018d}",
  dependency: "\u{f0dd6}",
  review: "\u{f0008}",
  work: "\u{f491}",
  personal: "\u{f46d}",
  backburner: "\u{f1a1b}",
};

export const glyph = (wake: Wake) => (wake.kind === "qa" && wake.on === "phone" ? "\u{f42c}" : glyphs[wake.kind]);

export const parkLabels = {
  manual: "Manual",
  blocked: "Blocked",
  dependency: "Dependencies",
  review: "External review",
  wait: "Scheduled",
  time: "Scheduled",
  soak: "Soaks",
  qa: "QA",
  check: "Checks",
  usage: "Usage",
  work: "Work",
  personal: "Personal",
  backburner: "Backburner",
} as const satisfies Record<Wake["kind"], string>;

const At = Schema.Union([Schema.Finite, Schema.String]);

export const Asked = Schema.Union([
  Manual,
  Schema.Struct({ kind: Schema.Literal("wait"), at: Schema.optional(At) }),
  Schema.Struct({ kind: Schema.Literal("time"), at: Schema.optional(At) }),
  Schema.Struct({ kind: Schema.Literal("soak"), at: At }),
  Usage,
  Schema.Struct({ ...Blocking, condition: Schema.String }),
  Qa,
  Check,
  Dependency,
  Review,
  Work,
  Personal,
  Backburner,
]);

export const Park = Schema.Struct({
  why: Schema.String,
  next: Schema.String,
  topic: Schema.optional(Name),
  note: Schema.optional(Schema.String),
  checkpoint: Schema.optional(Schema.String),
  wake: Wake,
  resume: Schema.Boolean,
  at: Schema.Finite,
  check: Schema.optional(Schema.Finite),
  by: Schema.String,
});
export type Park = typeof Park.Type;

export const fits = (text: string) => Buffer.byteLength(text) <= 32 * 1024;

export function validReason(text: string) {
  return text !== "" && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) && Array.from(text).length <= 120;
}

const valid = Schema.is(Park);

export function parked(metadata?: Readonly<Record<string, unknown>> | null): Park | undefined {
  const park = metadata?.park;
  return valid(park) ? park : undefined;
}

export const waitName = "Collab wait recheck";
export const proofName = "Park proof";
export const timeName = "Park time";
export const waitAlarm = Schema.is(Schema.Struct({ name: Schema.Literal(waitName), id: Schema.String }));
export const parkAlarm = Schema.is(Schema.Struct({ name: Schema.Literals([waitName, timeName]), id: Schema.String }));
export const waitInput = Schema.is(
  Schema.Struct({ id: Schema.String, notice: Schema.optional(Schema.String), quota: Schema.optional(Schema.String) }),
);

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

function clock(at: number, now = Date.now()) {
  const date = new Date(at);
  return date.toDateString() === new Date(now).toDateString() ? date.toTimeString().slice(0, 5) : when(at, now);
}

const rechecks = (at?: number, now?: number) =>
  at === undefined ? "usage reset time unknown" : `rechecks ${clock(at, now)} or on any result`;

export function waitLabel(why: string, at: number, width: number) {
  const suffix = ` · ${clock(at)}`;
  const room = Math.max(1, Math.min(30, Math.floor(width / 2) - 4 - Bun.stringWidth(suffix)));
  return Bun.sliceAnsi(why, 0, room, "…") + suffix;
}

export function label(wake: Wake, peer?: string) {
  switch (wake.kind) {
    case "manual":
      return "manual";
    case "wait":
      return rechecks(wake.at);
    case "time":
      return `until ${when(wake.at)}`;
    case "soak":
      return `soak · until ${when(wake.at)}`;
    case "usage":
      return `usage · ${wake.provider}`;
    case "blocked":
      return `blocked · ${peer ?? wake.on}`;
    case "qa":
      return `qa · ${wake.on}`;
    case "check":
      return "check";
    case "dependency":
      return `dependency · ${wake.on}`;
    case "review":
      return `external review · ${wake.on}`;
    case "work":
    case "personal":
    case "backburner":
      return wake.kind;
  }
}

function trigger({ wake, at }: Park) {
  switch (wake.kind) {
    case "manual":
      return "Cullyn's word";
    case "wait":
      return rechecks(wake.at, at);
    case "time":
      return when(wake.at, at);
    case "soak":
      return `${when(wake.at, at)}, once the data has soaked`;
    case "usage":
      return `${wake.provider} headroom`;
    case "blocked":
      return wake.request
        ? `${wake.on} confirming ${wake.condition} in reply to ${wake.request}`
        : `verified result from ${wake.on} (legacy hold; check manually)`;
    case "qa":
      return wake.on === "phone" ? "you on the phone" : "you at the desk";
    case "check":
      return "PM verifying the authorized read-only test";
    case "dependency":
      return `${wake.automation ?? (wake.human ? "Cullyn" : "confirmation")}: ${wake.on}`;
    case "review":
      return `Cullyn, an Owner or a PM clearing the external review: ${wake.on}`;
    case "work":
      return "Cullyn saying he's back on paid work";
    case "personal":
      return "Cullyn saying he's on personal time";
    case "backburner":
      return "related active work worth doing alongside it";
  }
}

const wakes = (park: Park) => `${trigger(park)}${park.topic ? ` · topic: ${park.topic}` : ""}`;

export const handoff = (park: Park) =>
  `${park.why} · wakes on ${wakes(park)} · next: ${park.next} · resume: ${park.resume}${park.note ? ` · note: ${JSON.stringify(park.note)}` : ""}`;

export const line = (park: Park) =>
  park.wake.kind === "wait"
    ? `Waiting: ${park.why} · ${wakes(park)} · next: ${park.next}`
    : `Parked: ${handoff(park)}. ${
        park.check === undefined
          ? "Stay parked and handle mail without resuming the work. If mail shows this park is over, check it and clear the park first."
          : `The next turn ends this park, whatever starts it. Otherwise the server checks this session again ${when(park.check, park.at)}.`
      }`;

const EXCERPT = 500;
const characters = new Intl.Segmenter();

export function excerpt(park: Park): Park {
  const points = Array.from(park.note ?? "");
  if (!park.note || points.length <= EXCERPT) return park;
  const cut = characters.segment(park.note).containing(points.slice(0, EXCERPT).join("").length)?.index;
  const shown = park.note.slice(0, cut);
  const left = points.length - Array.from(shown).length;
  return {
    ...park,
    note: `${shown} [${left} more character${left === 1 ? "" : "s"}; \`parked\` returns the whole note]`,
  };
}

export const reminder = (park: Park) => line(excerpt(park));
