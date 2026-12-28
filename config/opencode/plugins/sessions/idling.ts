import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { within } from "../guard/paths.ts";
import { attended } from "../guard/policy.ts";
import { mailbox, opened } from "../mail/store.ts";
import { screen } from "./inventory.ts";
import { located } from "./path.ts";
import { kind, recover, roles } from "./roles.ts";
import { read as snoozes } from "./snooze/ledger.ts";

const minute = 60_000;
const week = 7 * 24 * 60 * minute;
const late = 20;
const margin = 3;

type Period = { since: number; until: number };
type Letter = { id: string; sender: string; recipient: string; sent: number; delivered: number | null };
type Check = {
  id: string;
  park: number;
  started: number;
  decision: string | null;
  model: string | null;
  failed: number;
  woke: number | null;
  turn: number | null;
};
type Session = { id: string; directory: string; parentID: string | null; metadata: string | null; changed: number };
type Gap = { start: number; end: number | null };
type Turn = { wasted: number; rewritten: number | null };

const mailed = `
  SELECT id, sender, recipient, mail ->> '$.sent' AS sent, delivered FROM receipt
  WHERE host=? AND status<>'abandoned'`;
const checked = `
  SELECT v.id, v.park, v.started, v.decision, v.model, v.error IS NOT NULL AS failed, v.woke, r.hostSeq AS turn
  FROM verdict v JOIN receipt r ON r.host=v.host AND r.id=v.id WHERE v.host=?`;
const known = `
  SELECT id, directory, parent_id AS parentID, metadata, time_updated AS changed FROM session_v2 WHERE id IN (SELECT value FROM json_each(?))`;
const quiet = `
  SELECT i.time_created AS start, (SELECT n.time_created FROM session_message n
    WHERE n.session_id=i.session_id AND n.seq>i.seq AND n.type NOT IN ('system','model-switched','location-switched')
    ORDER BY n.seq LIMIT 1) AS end
  FROM session_message i WHERE i.session_id=?1 AND i.type='idle' AND i.seq>=coalesce((
    SELECT seq FROM session_message WHERE session_id=?1 AND type='idle' AND time_created<?2
    ORDER BY time_created DESC LIMIT 1),0)`;
const woken = `
  WITH stop AS (SELECT min(seq) AS seq FROM session_message WHERE session_id=?1 AND type='idle' AND seq>?2),
  step AS (
    SELECT id, seq, data ->> '$.tokens.cache.read' AS warm,
      (data ->> '$.tokens.cache.write') + (data ->> '$.tokens.input') AS fresh
    FROM session_message WHERE session_id=?1 AND type='assistant' AND seq>?2
      AND seq<coalesce((SELECT seq FROM stop),9e15))
  SELECT (SELECT seq FROM stop) IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM step JOIN session_part p ON p.message_id=step.id WHERE p.type='tool') AS wasted,
    (SELECT iif(fresh>warm,fresh,0) FROM step WHERE warm IS NOT NULL ORDER BY seq LIMIT 1) AS rewritten`;

const standing = ["owner", "coordinator", "ongoing"] as const;
const labels = [...standing.map((role) => `${roles[role].label}s`), "Everyone else"];

function receivers(db: Database, letters: Letter[]) {
  const ids = [...new Set(letters.flatMap(({ sender, recipient }) => [sender, recipient]))];
  const { hidden, roots } = screen(db, ids);
  const { groups, returns } = snoozes(db);
  const intervals = [...returns, ...groups.filter((group) => group.phase === "active")];
  const names = new Map<string, string>();
  const closed = new Map<string, number>();
  for (const { metadata, changed, ...session } of db.query<Session, [string]>(known).all(JSON.stringify(ids))) {
    if (attended.some((root) => within(session.directory, root))) hidden.add(session.id);
    const assignment = recover({ ...session, metadata: JSON.parse(metadata ?? "{}") });
    names.set(session.id, labels.at(standing.findIndex((role) => assignment && kind(assignment) === role))!);
    if (!roots.has(session.id)) closed.set(session.id, changed);
  }
  return letters
    .filter(({ sender, recipient }) => !hidden.has(sender) && !hidden.has(recipient))
    .map((letter) => ({
      letter,
      who: intervals.some(
        (row) =>
          (!("at" in row) || row.at > letter.sent) &&
          row.members.some(({ id, joined }) => id === letter.recipient && (joined ?? row.since) <= letter.sent),
      )
        ? "Snoozing"
        : names.get(letter.recipient)!,
      closed: closed.get(letter.recipient) ?? Infinity,
    }));
}

const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);

function judged(checks: Check[]) {
  const idle = checks.some(({ park, decision }) => park <= 0 && decision !== null);
  const said = ["wake", "wait"].find((word) => checks.some(({ decision }) => decision === word));
  if (checks.some(({ failed }) => failed)) return { idle, said, why: "after a failed check" };
  const spared = checks.some(({ decision }) => decision === "wait");
  return { idle, said, why: spared ? "first judged able to wait" : "with no stored reason" };
}

export function gather(file: string, { since, until }: Period) {
  const host = realpathSync(file);
  const before = 2 * since - until;
  const inside = (at: number) => at >= since && at < until;
  const [mail, checks] = opened(mailbox(file), (db) => [
    db.query<Letter, [string]>(mailed).all(host),
    Map.groupBy(db.query<Check, [string]>(checked).all(host), ({ id }) => id),
  ]);
  return opened(file, (db) => {
    const shown = receivers(db, mail);
    const gaps = new Map<string, Gap[]>();
    const letters = shown.flatMap(({ who, closed, letter: { id, recipient, sent, delivered } }) => {
      if (sent < before || sent >= until) return [];
      const idle = gaps.get(recipient) ?? db.query<Gap, [string, number]>(quiet).all(recipient, before);
      gaps.set(recipient, idle);
      const now = inside(sent);
      const limit = now ? until : since;
      const end = Math.min(delivered ?? limit, limit, closed);
      const spans = idle.map((gap) => Math.min(gap.end ?? end, end) - Math.max(gap.start, sent));
      const wait = total(spans.map((ms) => Math.max(ms, 0))) / minute;
      return [{ who, now, wait, ...judged((checks.get(id) ?? []).filter(({ started }) => started < limit)) }];
    });
    const tried = shown.flatMap(({ who, letter: { id, recipient } }) =>
      (checks.get(id) ?? []).map((check) => ({ who, recipient, check })),
    );
    const wakes = tried.flatMap(({ who, recipient, check: { woke, turn } }) => {
      if (woke === null || turn === null || !inside(woke)) return [];
      const { wasted, rewritten } = db.query<Turn, [string, number]>(woken).get(recipient, turn)!;
      return [{ who, wasted, rewritten }];
    });
    const recent = tried.filter(({ check }) => inside(check.started) && (check.decision || check.failed));
    return { letters, wakes, tried: recent.map(({ who, check: { failed, model } }) => ({ who, failed, model })) };
  });
}

type Facts = ReturnType<typeof gather>;
type Letters = Facts["letters"];

const percent = new Intl.NumberFormat("en-US", { style: "percent" });
const compact = new Intl.NumberFormat("en-US", { notation: "compact" });
const clock = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const tally = (names: string[]) =>
  [...Map.groupBy(names, (name) => name)].map(([name, { length }]) => `${length} ${name}`).join(", ");

function measure(letters: Letters) {
  const waits = letters.map(({ wait }) => wait).toSorted((a, b) => a - b);
  const held = waits.filter((wait) => wait >= late);
  const cell = `${held.length} of ${waits.length}, ${Math.round(total(held) / 60)} h`;
  const median = (waits[(waits.length - 1) >> 1] + waits[waits.length >> 1]) / 2;
  return { count: waits.length, held: held.length, median, cell };
}

const periods = (letters: Letters) => [letters.filter(({ now }) => now), letters.filter(({ now }) => !now)] as const;

type Measure = ReturnType<typeof measure>;

function change(now: Measure, prior: Measure) {
  if (!prior.count) return "has no earlier period to compare with";
  const [share, past] = [now, prior].map(({ held, count }) => held / count);
  const both = (now.held + prior.held) / (now.count + prior.count);
  const noise = margin * Math.sqrt(both * (1 - both) * (1 / now.count + 1 / prior.count));
  const level = noise > 0.05 ? "can't be called up or down from so few letters" : "stayed about the same";
  return Math.abs(share - past) <= noise ? level : share > past ? "went up" : "went down";
}

const share = ({ held, count }: Measure) => percent.format(held / count);
const against = (prior: Measure, show: (prior: Measure) => string) =>
  prior.count ? `, against ${show(prior)} the period before` : "";

function lead(letters: Letters) {
  const sets = periods(letters);
  const [now, prior] = sets.map(measure);
  if (!now.count) return ["no mail was sent."];
  const [need, past] = sets.map((set) =>
    measure(set.some(({ idle }) => idle) ? set.filter(({ said }) => said === "wake") : []),
  );
  const held = sets[0].filter(({ wait }) => wait >= late);
  const [stuck, spared] = ["wake", "wait"].map((word) => held.filter(({ said }) => said === word));
  const why = stuck.length ? ` (${tally(stuck.map((letter) => letter.why))})` : "";
  const sat = `sat ${late} idle minutes or more`;
  if (!sets[0].some(({ idle }) => idle))
    return [
      `waiting ${change(now, prior)}: ${share(now)} of letters ${sat}${against(prior, share)}.`,
      `Of the ${held.length} that sat that long, the judge said ${spared.length} could wait and ${stuck.length} should wake their session${why}.`,
    ];
  return [
    need.count
      ? `waiting for needed mail ${change(need, past)}: ${need.held} of ${need.count} letters the judge said should wake a session still ${sat}${why}${against(past, (m) => `${m.held} of ${m.count}`)}.`
      : "the judge found no mail that should wake a session.",
    `Counting all mail, including what could wait, waiting ${change(now, prior)}: ${share(now)} of letters ${sat}${against(prior, share)}.`,
  ];
}

const heads = `|Waited ${late}+ min|Period before|Told to wake|Median|Still ${late}+|Wakes|Wasted|Cold tokens|Failed`;

function row(name: string, { letters, wakes, tried }: Facts) {
  const [now, prior] = periods(letters);
  const told = measure(now.filter(({ said }) => said === "wake"));
  return [
    name,
    measure(now).cell,
    measure(prior).cell,
    told.count,
    told.count ? `${Math.round(told.median)} min` : "-",
    told.held,
    wakes.length,
    wakes.filter(({ wasted }) => wasted).length,
    compact.format(total(wakes.map(({ rewritten }) => rewritten ?? 0))),
    tried.filter(({ failed }) => failed).length,
  ].map(String);
}

const of = <T extends { who: string }>(facts: T[], name: string) => facts.filter(({ who }) => who === name);

export function report({ letters, wakes, tried }: Facts, { since, until }: Period) {
  const table = [heads.split("|"), row("All", { letters, wakes, tried })];
  const each = ["Snoozing", ...labels].map((name) =>
    row(name, { letters: of(letters, name), wakes: of(wakes, name), tried: of(tried, name) }),
  );
  table.splice(1, 0, ...each);
  const widths = table[0].map((_, column) => Math.max(...table.map((cells) => cells[column].length)));
  table.splice(
    1,
    0,
    widths.map((width) => "-".repeat(width)),
  );
  const failed = tried.filter((check) => check.failed).map(({ model }) => model ?? "with no model stored");
  const [first, second] = lead(letters);
  return [
    `From ${clock.format(since)} to ${clock.format(until)}, ${first}`,
    ...(second ? [second] : []),
    `${failed.length} of ${tried.length} judge verdicts had a failed check${failed.length ? `: ${tally(failed)}` : ""}.`,
    "",
    ...table.map((cells) => `| ${cells.map((cell, column) => cell.padEnd(widths[column])).join(" | ")} |`),
  ].join("\n");
}

function moment(text: string) {
  const at = Date.parse(text.includes(":") ? text : `${text} 00:00`);
  if (Number.isNaN(at)) throw new Error(`can't read the time ${text}`);
  return at;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { since: { type: "string" }, until: { type: "string" } } });
    const until = values.until ? moment(values.until) : Date.now();
    const period = { since: values.since ? moment(values.since) : until - week, until };
    if (period.since >= until) throw new Error("--since must come before --until");
    console.log(report(gather(located("latest"), period), period));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
