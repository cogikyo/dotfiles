import type { Database } from "bun:sqlite";
import type { Plugin } from "@opencode/plugin";
import { SessionMessage } from "@opencode/schema/session-message";
import { Option, Schema } from "effect";
import { warn } from "../commons/events.ts";
import { kept as keptTopics } from "../commons/keeper.ts";
import { deciding, ledger as questions, reserve } from "../mail/admission.ts";
import { located } from "../mail/receipts.ts";
import { opened } from "../mail/store.ts";
import { running } from "../run/state.ts";
import { completed, readFlow } from "../workflow/state.ts";
import { requests } from "./handoff.ts";
import { reply } from "./hold.ts";
import { parked, type Park } from "./park.ts";
import { activity } from "./query.ts";
import { leads } from "./roles.ts";
import { namespace } from "./snooze/key.ts";
import { active as snoozed, type Ledger as Snoozes, read as snoozes } from "./snooze/ledger.ts";
import { type Fact, roster, snapshot } from "./snooze/roster.ts";
import { reader } from "./stops.ts";
import { furthest } from "./terms.ts";
import { serial } from "./writes.ts";

const minute = 60_000;
const hour = 60 * minute;
const calm = 12 * hour;
const first = 24 * hour;
const patient = 96 * hour;
const gap = 5 * minute;
const pace = 10 * minute;
const longest = hour;
const key = "quiet";
const stored = namespace("sessions") + key;

const Check = Schema.Struct({ at: Schema.Finite, message: Schema.String, wait: Schema.Finite });
type Check = typeof Check.Type;
const Ledger = Schema.fromJsonString(Schema.Record(Schema.String, Check));
const decode = Schema.decodeUnknownSync(Ledger);
const readable = Schema.decodeUnknownOption(Ledger);

export type Seat = {
  id: string;
  title: string;
  directory: string;
  workspaceID: string | null;
  quiet: number;
  busy: boolean;
  park?: Pick<Park, "at" | "check">;
  last?: Check;
  stands?: boolean;
  skip?: string;
};
export type Due = Seat & { due: number; wait: number; offer: "none" | "make" | "made" };

function rank(seat: Seat): Due {
  const { park, last, stands, quiet } = seat;
  const waited = park?.check === undefined ? 0 : hour * Math.round((park.check - park.at) / hour);
  const wait = waited ? Math.min(2 * waited, furthest) : stands && last ? last.wait : first;
  const due = Math.max(park?.check ?? quiet + calm, (last?.at ?? 0) + calm);
  return { ...seat, due, wait, offer: waited === patient ? "make" : wait > patient ? "made" : "none" };
}

export function decide(seats: readonly Seat[], now: number) {
  const ranked = seats
    .filter(({ skip }) => !skip)
    .map(rank)
    .toSorted((a, b) => a.due - b.due);
  const recent = seats.flatMap(({ last }) => last?.at ?? []);
  const held =
    recent.some((at) => now - at < gap) || seats.some(({ busy, last }) => busy && last && now - last.at < longest);
  return {
    held,
    due: ranked.filter(({ due }) => due <= now),
    later: ranked.filter(({ due }) => due > now),
    skipped: seats.filter(({ skip }) => skip),
  };
}

const seating = `
  SELECT id FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL
    AND metadata ->> '$.sessionRole.role' IN ('owner', 'coordinator')`;

const is = activity("s");
const trees = `
  WITH RECURSIVE tree(root, id) AS (
    SELECT value, value FROM json_each(?1)
    UNION SELECT tree.root, s.id FROM tree JOIN session_v2 s ON s.parent_id = tree.id
  )
  SELECT root, max(max(coalesce(s.time_busy, 0), coalesce(s.time_idle, 0))) AS quiet,
    max(${is.busy} OR ${is.suspended} OR ${is.compacting}
      OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id AND (type != 'synthetic' OR s.doorbell))
      OR EXISTS (SELECT 1 FROM ${is.jobs}) OR s.id IN (SELECT value FROM json_each(?2))) AS active,
    max(s.id = tree.root AND (${is.busy} OR ${is.suspended} OR ${is.compacting}
      OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id = s.id AND (type != 'synthetic' OR s.doorbell)))) AS busy
  FROM tree JOIN session_v2 s ON s.id = tree.id GROUP BY root`;
type Tree = { root: string; quiet: number; active: number; busy: number };

const asking = "SELECT DISTINCT value ->> '$.root' AS root FROM kv WHERE key GLOB ? AND value ->> '$.state' = 'open'";
const cards = (db: Database): ReadonlySet<string> =>
  new Set(
    db
      .query<{ root: string }, [string]>(asking)
      .all(questions)
      .map(({ root }) => root),
  );

const since = `
  WITH mark AS (SELECT seq FROM session_message WHERE session_id = ?1 AND id = ?2),
  later AS (SELECT * FROM session_message WHERE session_id = ?1 AND seq > (SELECT seq FROM mark)
    AND type IN ('user', 'synthetic', 'idle')),
  ended AS (SELECT min(seq) AS seq FROM later WHERE type = 'idle')
  SELECT 1 FROM mark WHERE (SELECT count(*) FROM later WHERE type = 'idle') <= ?3
    AND NOT EXISTS (SELECT 1 FROM later WHERE ${reply("lab")}
      OR (type != 'idle' AND seq > (SELECT seq FROM ended)
        AND coalesce(data ->> '$.metadata.source', '') NOT IN ('question', 'done', 'park', 'commons')
        AND json_type(data, '$.metadata.instruction.paths') IS NOT 'array'))`;

const stands = (db: Database, id: string, { message, wait }: Check, ended = 0) =>
  !!db.query(since).get(id, message, ended + Number(wait > patient));

const record = (db: Database) =>
  db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(stored)?.value ?? "{}";
const load = (db: Database) => decode(record(db));

export const backoff = (file: string, id: string) =>
  opened(file, (db) => {
    const last = Option.getOrUndefined(readable(record(db)))?.[id];
    return last && stands(db, id, last) ? last.wait : first;
  });

const planning = ({ flow }: Pick<Fact, "flow">) => !!flow && !completed(readFlow(JSON.parse(flow)));

type Held = { project: Snoozes; asked: ReadonlySet<string> };

function barrier({ id, metadata, out, stopped, held }: Fact, { project, asked }: Held) {
  const park = parked(metadata);
  if (stopped) return "Cullyn stopped it";
  if (park?.wake.kind === "wait") return "its own short wait is running";
  if (metadata.park !== undefined && park?.check === undefined)
    return "Cullyn already parked it, or its park is older than its role";
  if (held) return "Cullyn's freeze on its work still holds";
  if (snoozed(project, id)) return "its project is snoozed";
  if (out === "undo") return "it has a staged undo";
  if (out === "goal") return "it has a running goal";
  if (metadata.parkAsk !== undefined) return "it has an open Park card";
  if (asked.has(id)) return "it has an open question or Run card";
}

export const standing = (file: string, id: string) =>
  snapshot(file, (db) => {
    const project = snoozes(db);
    const fact = roster(db, project, [id]).get(id);
    if (!fact) return { bar: "it's hidden, or forked from a session that's gone" };
    const unread = fact.metadata.parkReturn !== undefined && "the notice that ended its last park hasn't reached it";
    return { bar: barrier(fact, { project, asked: cards(db) }) || unread, planned: planning(fact) };
  });

type Read = Held & { file: string; tree?: Tree; stop: boolean };

function obstacle(fact: Fact, { file, tree, stop, ...read }: Read) {
  if (!tree?.quiet) return "hasn't run yet";
  if (stop) return "stopped by a safety filter";
  const bar = barrier(fact, read);
  if (bar) return bar;
  if (tree.active) return "something in its tree is running or queued";
  if (fact.out === "publish") return "it has a Publish card";
  if (deciding(file, fact.id)) return "it has an open card";
  if (planning(fact)) return "it has a running plan";
  if (!located(fact)) return "its folder is gone";
}

export function survey(file: string): Seat[] {
  const runs = JSON.stringify(running().map(({ sessionID }) => sessionID));
  return snapshot(file, (db) => {
    const project = snoozes(db);
    const kept = load(db);
    const seated = db.query<{ id: string }, []>(seating).all();
    const facts = roster(
      db,
      project,
      seated.map(({ id }) => id),
    );
    const found = [...facts.values()].filter(({ id, metadata }) => leads({ id, metadata, time: {} }));
    const ids = found.map(({ id }) => id);
    const grown = new Map(
      db
        .query<Tree, [string, string]>(trees)
        .all(JSON.stringify(ids), runs)
        .map((tree) => [tree.root, tree]),
    );
    const asked = cards(db);
    const stopped = reader(db, ids);
    return found.map((fact) => {
      const { id, title, directory, workspaceID } = fact;
      const tree = grown.get(id);
      const last = kept[id];
      const park = parked(fact.metadata);
      const skip = obstacle(fact, { file, tree, project, asked, stop: !!stopped(id) });
      return {
        id,
        title: title ?? id,
        directory,
        workspaceID,
        quiet: tree?.quiet ?? 0,
        busy: !!tree?.busy,
        ...(park && { park: { at: park.at, check: park.check } }),
        ...(last && { last, stands: !park && stands(db, id, last, 1) }),
        ...(skip && { skip }),
      };
    });
  });
}

type Look = string | ((session: { id: string; directory: string }) => string | undefined);
export const looks: readonly Look[] = [
  "**Promises:** what your standing notes and last replies said you'd do.",
  "**Mail:** read every letter that arrived with this check, even an `update` that says there's nothing to do. It can hold the result you were waiting for.",
  "**Cards:** find the ones you raised with `questions` and read any answer you haven't acted on.",
  "**Sessions you're waiting on:** look each one up with `sessions` now. One may have finished and closed without telling you.",
  "**Dates and outside events:** check the source again, and whether the date has passed or moved.",
];

const offers = {
  none: [],
  made: ["- If you've already offered to close or take something on, don't offer again unless something has changed."],
  make: [
    "- If there's still no work left, suggest closing with `done`, or raise one concrete thing you could take on with `questions`.",
    "  - If Cullyn says no, park again without asking twice.",
  ],
};

async function topics(file: string, id: string, fail: (error: unknown) => void) {
  try {
    const all = await keptTopics(file, id, AbortSignal.timeout(1000));
    if (!all.length) return;
    const shown = all.slice(0, 6).map(({ name, until, posts, letters, waiting }) => {
      const end = until === undefined ? "no end date" : `until ${new Date(until).toISOString().slice(0, 16)}Z`;
      return `\`${name}\` (${end}): ${posts.length} post${posts.length === 1 ? "" : "s"}, ${letters.length} letter${letters.length === 1 ? "" : "s"}, ${waiting.length} blocked`;
    });
    if (shown.length < all.length) shown.push(`${all.length - shown.length} more on the board`);
    return `**Topics you keep:** since each note, ${shown.join("; ")}.`;
  } catch (error) {
    warn("quiet check topics", error, (what, err) => fail(new Error(what, { cause: err })));
  }
}

export function prompt(seat: Due, now: number, topicLine?: string) {
  const seen = looks.flatMap((look) => (typeof look === "string" ? look : (look(seat) ?? [])));
  if (topicLine) seen.push(topicLine);
  return [
    `Automatic check, not a message from Cullyn. It approves nothing. This session has been quiet for ${Math.floor((now - seat.quiet) / hour)} hours, so decide what it does next.`,
    "",
    "Look again, and trust what each source says now over your notes:",
    "",
    ...seen.map((line) => `- ${line}`),
    "",
    "Then finish this turn one of these ways:",
    "",
    "- Do anything that's ready and already approved.",
    "- Raise a card for anything Cullyn should do or decide, unless one is already open.",
    ...offers[seat.offer],
    "- Otherwise park this session with `session_park`. In `why`, give the reason in a few plain words, because Cullyn reads it in Lab's Parked tab.",
    "  - Waiting on a session: `blocked`, with that session and the exact result. If you already asked for it, repeat the same `condition` word for word, so a request it hasn't answered isn't sent twice.",
    "  - Waiting on a real date: `time`, with that date in `at`.",
    "  - Waiting on something else: `dependency`, naming it in `on`.",
    "  - No work left: `time` without `at`. The server picks the date.",
    "",
    `Whatever you pick, the next check comes ${seat.wait / hour} hours after you park. Mail, Cullyn or a job can still wake you before then.`,
  ].join("\n");
}

const workers = Symbol.for("opencode.quiet.workers");
type Site = { ticks: Set<() => void>; swept: number };
const host = globalThis as typeof globalThis & { [workers]?: Map<string, Site> };
const sites = (host[workers] ??= new Map());

export function checks(ctx: Plugin.Context, file: string, fail: (error: unknown) => void) {
  const send = async ({ id, directory, workspaceID }: Due) => {
    const desk = await requests({ directory, workspaceID }, id);
    if (desk?.forms.length || desk?.permissions) return false;
    const topicLine = await topics(file, id, fail);
    return serial(id, async () => {
      const release = reserve(file, id);
      if (!release) return false;
      try {
        const now = Date.now();
        const { held, due } = decide(survey(file), now);
        const seat = due.find((item) => item.id === id);
        if (held || !seat || seat.directory !== directory) return false;
        const message = SessionMessage.ID.create();
        const kept = Object.entries(opened(file, load)).filter(([, { at }]) => now - at < 366 * 24 * hour);
        await ctx.storage.set(key, { ...Object.fromEntries(kept), [id]: { at: now, message, wait: seat.wait } });
        await ctx.session.synthetic({
          sessionID: id,
          id: message,
          text: prompt(seat, now, topicLine),
          description: "Quiet check",
          metadata: { source: "park", state: "check" },
          resume: true,
        });
        return true;
      } finally {
        release();
      }
    });
  };

  const sweep = async () => {
    const now = Date.now();
    if (Object.values(opened(file, load)).some(({ at }) => now - at < gap)) return;
    const { held, due } = decide(survey(file), now);
    if (held) return;
    for (const seat of due) {
      try {
        if (await send(seat)) return;
      } catch (error) {
        fail(error);
      }
    }
  };

  const start = () => {
    const site = sites.getOrInsertComputed(file, () => ({ ticks: new Set(), swept: 0 }));
    const tick = () => {
      const now = Date.now();
      if (site.ticks.values().next().value !== tick || now - site.swept < pace) return;
      site.swept = now;
      void sweep().catch(fail);
    };
    site.ticks.add(tick);
    const timer = setInterval(tick, minute);
    return () => {
      clearInterval(timer);
      site.ticks.delete(tick);
    };
  };

  return { sweep, start };
}
