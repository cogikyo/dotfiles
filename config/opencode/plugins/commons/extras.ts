import type { Database } from "bun:sqlite";
import { audit, effects, feedback } from "./controls.ts";
import type { Stored } from "./events.ts";
import type { Snapshot, Topic as Card } from "./rpc.ts";
import { day } from "./store.ts";
import { opening, type Person, tagged } from "./topics.ts";

type Pulse = NonNullable<Snapshot["pulse"]>;
type Entry = Pulse["rows"][number];
type Act = Omit<Entry, "at" | "to"> & { at: number; peer: string | null; space: string };
type Visible = ReadonlyMap<string, Person>;

function activity(
  db: Database,
  visible: Visible,
  lives: Map<string, number>,
  window: { through: number; now: number },
) {
  const { through, now } = window;
  const entries = db.query<Act, [number, number]>(
    "SELECT id,space,topic,life,at,act,session,peer FROM pulse WHERE id<=? AND id>? ORDER BY id DESC",
  );
  let since = db
    .query<{ since: number }, [number, number]>(
      "SELECT coalesce(min(id)-1,?1) AS since FROM pulse INDEXED BY by_time WHERE id<=?1 AND at>=?2",
    )
    .get(through, now - day)!.since;
  const rows: Entry[] = [];
  for (const { space, at, peer, ...row } of entries.iterate(through, since)) {
    if (at < now - day) continue;
    if (space !== "personal" || lives.get(row.topic) !== row.life || !visible.has(row.session)) continue;
    if (peer && !visible.has(peer)) continue;
    if (rows.length === 200) {
      since = row.id;
      break;
    }
    rows.push({ ...row, at: new Date(at).toISOString(), ...(row.act === "mail" && peer && { to: peer }) });
  }
  return { through, since, rows: rows.toReversed() };
}

type Cut = { at: number; rows: unknown[]; item: unknown };

function trimmable() {
  const groups: Record<"reactions" | "votes" | "subscribers", Cut[]> = { reactions: [], votes: [], subscribers: [] };
  function track(kind: keyof typeof groups, rows: unknown[], times: number[]) {
    for (let i = rows.length - 1; i >= 0; i--) groups[kind].push({ at: times[i], rows, item: rows[i] });
  }
  function ordered() {
    return Object.values(groups).flatMap((items) => items.toSorted((a, b) => a.at - b.at));
  }
  return { track, ordered };
}

type Source = {
  events: Map<string, Stored[]>;
  visible: Visible;
  now: number;
  through: number;
};

export function extend(db: Database, cards: Card[], source: Source) {
  const { visible, events } = source;
  const { track, ordered } = trimmable();
  const lives = new Map<string, number>();
  const topics = cards.map((card) => {
    const rows = events.get(card.name)!;
    if (rows.some((row) => row.unrated && visible.has(row.session))) return card;
    const life = opening(rows).seq;
    lives.set(card.name, life);
    const current = rows.filter((row) => row.seq >= life);
    const alerts = effects(db, visible, { space: "personal", life, through: source.through });
    const { levels, subscribers } = audit(current, visible, alerts);
    subscribers.rows.length = Math.min(100, subscribers.rows.length);
    track(
      "subscribers",
      subscribers.rows,
      subscribers.rows.map((sub) => Date.parse(sub.at)),
    );
    const marks = feedback(current, visible, track);
    const byID = new Map(rows.map((row) => [row.seq, row]));
    function message<T extends { seq: number }>(entry: T) {
      const row = byID.get(entry.seq)!;
      if (row.kind !== "post" && row.kind !== "note") throw new Error("commons: missing message");
      const { level, why } = row.data;
      const base = { ...entry, ...(level && { level, why }) };
      if (row.kind === "note") return { ...base, ...marks(entry.seq) };
      const { on, reply, idea, to } = row.data;
      return {
        ...base,
        ...(on && { on }),
        ...(reply && { reply }),
        ...(idea && { idea }),
        ...tagged(to, visible),
        ...marks(entry.seq, idea),
      };
    }
    return {
      ...card,
      life,
      levels,
      subscribers,
      ...(card.note && { note: message(card.note) }),
      versions: card.versions.map(message),
      posts: card.posts.map(message),
    };
  });
  return { topics, pulse: activity(db, visible, lives, source), ordered };
}

export function trim<T>(extra: ReturnType<typeof extend>, attempt: (topics: Card[], pulse: Pulse) => T | undefined) {
  const { topics, pulse } = extra;
  const full = attempt(topics, pulse);
  if (full) return full;
  const cuts = extra.ordered();
  let position = 0;
  const sample = (removed: number) => {
    const stop = Math.max(0, removed - pulse.rows.length);
    while (position < stop) cuts[position++].rows.pop();
    while (position > stop) {
      const { rows, item } = cuts[--position];
      rows.push(item);
    }
    const since = pulse.rows[Math.min(removed, pulse.rows.length) - 1]?.id ?? pulse.since;
    return attempt(topics, { through: pulse.through, since, rows: pulse.rows.slice(removed) });
  };
  let low = 1;
  let high = pulse.rows.length + cuts.length;
  let best = sample(high);
  if (!best) return;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = sample(mid);
    if (candidate) {
      best = candidate;
      high = mid;
    } else low = mid + 1;
  }
  return best;
}
