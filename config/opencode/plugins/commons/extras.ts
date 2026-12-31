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
  const entries = db.query<Act, [number]>(
    "SELECT id,space,topic,life,at,act,session,peer FROM pulse WHERE id<=? ORDER BY id DESC",
  );
  const expired = db
    .query<{ since: number }, [number, number]>(
      "SELECT coalesce(min(id)-1,?1) AS since FROM pulse INDEXED BY by_time WHERE id<=?1 AND at>=?2",
    )
    .get(through, now - day)!.since;
  const rows: Entry[] = [];
  let since = 0;
  for (const { space, at, peer, ...row } of entries.iterate(through)) {
    if (space !== "personal" || lives.get(row.topic) !== row.life || !visible.has(row.session)) continue;
    if (peer && !visible.has(peer)) continue;
    if (row.id <= expired || rows.length === 200) {
      since = row.id;
      break;
    }
    if (at >= now - day)
      rows.push({ ...row, at: new Date(at).toISOString(), ...(row.act === "mail" && peer && { to: peer }) });
  }
  return { through, since: rows.length ? since : through, rows: rows.toReversed() };
}

type Item = { rows?: unknown[]; item: unknown; adjustment: number };
type Detail = { kind: "reactions" | "votes" | "subscribers"; rows: unknown[]; times: number[] };

function detach(details: Detail[]) {
  return details
    .toReversed()
    .flatMap(({ kind, rows, times }) =>
      rows.splice(0).map((item, i) => ({ kind, rows, item, at: times[i], adjustment: Number(i > 0) })),
    );
}

type Source = {
  events: Map<string, Stored[]>;
  visible: Visible;
  now: number;
  through: number;
};

export function extend(db: Database, cards: Card[], source: Source) {
  const { visible, events } = source;
  const subscriptions: Detail[] = [];
  const details = new Map<number, Detail[]>();
  const lives = new Map<string, number>();
  const topics = cards.map((card) => {
    const rows = events.get(card.name)!;
    if (rows.some((row) => row.unrated && visible.has(row.session))) return card;
    const life = opening(rows).seq;
    lives.set(card.name, life);
    const current = rows.filter((row) => row.seq >= life);
    const alerts = effects(db, visible, life);
    const { levels, subscribers } = audit(current, visible, alerts);
    subscribers.rows.length = Math.min(100, subscribers.rows.length);
    subscriptions.push({
      kind: "subscribers",
      rows: subscribers.rows,
      times: subscribers.rows.map((sub) => Date.parse(sub.at)),
    });
    let pending: Detail[] = [];
    const marks = feedback(current, visible, (kind, ids, times) => pending.push({ kind, rows: ids, times }));
    const byID = new Map(rows.map((row) => [row.seq, row]));
    function message<T extends { seq: number }>(entry: T) {
      const row = byID.get(entry.seq)!;
      if (row.kind !== "post" && row.kind !== "note") throw new Error("commons: missing message");
      const { level, why } = row.data;
      const detail = marks(entry.seq, row.kind === "post" && row.data.idea);
      if (pending.length) {
        details.set(entry.seq, pending);
        pending = [];
      }
      const base = { ...entry, ...(level && { level, why }), ...detail };
      if (row.kind === "note") return base;
      const { on, reply, idea, to } = row.data;
      return {
        ...base,
        ...(on && { on }),
        ...(reply && { reply }),
        ...(idea && { idea }),
        ...tagged(to, visible),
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
  return { topics, pulse: activity(db, visible, lives, source), details, subscriptions };
}

function recent(pulse: Pulse, removed: number) {
  const since = pulse.rows[removed - 1]?.id ?? pulse.since;
  return { through: pulse.through, since, rows: pulse.rows.slice(removed) };
}

function activityItems(pulse: Pulse): Item[] {
  return pulse.rows
    .map((item, i) => {
      const since = pulse.rows[i - 1]?.id ?? pulse.since;
      const adjustment = Number(i < pulse.rows.length - 1) + String(since).length - String(item.id).length;
      return { item, adjustment };
    })
    .toReversed();
}

function history(cards: Card[]) {
  const rows = (["versions", "posts"] as const).flatMap((kind) =>
    cards
      .flatMap<{ seq: number; at: string }>((card) => card[kind])
      .toSorted((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq),
  );
  const order = new Map(rows.map((row, i) => [row.seq, i]));
  const rank = (seq: number) => order.get(seq) ?? Infinity;
  function retain(topics: Card[], removed: number) {
    if (!removed) return topics;
    const keep = ({ seq }: { seq: number }) => rank(seq) >= removed;
    return topics.map((topic) => {
      const versions = topic.versions.filter(keep);
      const posts = topic.posts.filter(keep);
      return {
        ...topic,
        versions,
        posts,
        versions_omitted: topic.versions_omitted + topic.versions.length - versions.length,
        posts_omitted: topic.posts_omitted + topic.posts.length - posts.length,
      };
    });
  }
  return { retain, count: rows.length, rank, hasPosts: cards.some((card) => card.posts.length) };
}

type Cost = { size: number; people: Snapshot["people"] };
type Scale<T> = {
  measure: (topics: Card[], pulse?: Pulse) => Cost & { data: T };
  weigh: (row: unknown) => Cost;
};
const limit = 512 * 1024;
const allowance = 96 * 1024;
const maxPeople = 2000;

function checked<T>(candidate: Cost & { data: T }, max: number) {
  if (candidate.size <= max && Object.keys(candidate.people).length <= maxPeople) return candidate.data;
}

function meter(core: Cost, weigh: Scale<unknown>["weigh"]) {
  const refs = new Map(Object.keys(core.people).map((id) => [id, 1]));
  let size = core.size;
  function change(piece: Cost, direction: 1 | -1) {
    size += direction * piece.size;
    for (const id of Object.keys(piece.people)) {
      const before = refs.get(id) ?? 0;
      const after = before + direction;
      if (!before || !after) size += direction * (Buffer.byteLength(JSON.stringify({ [id]: piece.people[id] })) - 1);
      if (after) refs.set(id, after);
      else refs.delete(id);
    }
  }
  return {
    get size() {
      return size;
    },
    get people() {
      return refs.size;
    },
    fits(max: number) {
      return size <= max && refs.size <= maxPeople;
    },
    add({ item, adjustment }: Item) {
      const piece = weigh(item);
      piece.size += adjustment;
      change(piece, 1);
      return piece;
    },
    drop: (piece: Cost) => change(piece, -1),
  };
}

function ledger(topics: Card[], cuts: ReturnType<typeof history>, scale: Scale<unknown>, pulse?: Pulse) {
  const total = meter(scale.measure(cuts.retain(topics, cuts.count), pulse), scale.weigh);
  const pieces: Cost[] = [];
  for (const topic of topics) {
    for (const kind of ["versions", "posts"] as const) {
      const rows = topic[kind].toSorted((a, b) => cuts.rank(a.seq) - cuts.rank(b.seq));
      for (const [i, row] of rows.entries()) {
        const omitted = topic[`${kind}_omitted`] + i;
        const adjustment = Number(i < rows.length - 1) + String(omitted).length - String(omitted + 1).length;
        pieces[cuts.rank(row.seq)] = total.add({ item: row, adjustment });
      }
    }
  }
  return { total, drop: (index: number) => total.drop(pieces[index]) };
}

function choose(
  base: ReturnType<typeof ledger>,
  extended: ReturnType<typeof ledger>,
  optional: Item[],
  cuts: ReturnType<typeof history>,
) {
  let fallback: number | undefined;
  let chosen;
  let added = 0;
  for (let removed = 0; ; removed++) {
    if (base.total.fits(limit)) fallback ??= removed;
    if (removed === cuts.count && cuts.hasPosts && fallback !== removed) break;
    const max = Math.min(limit, base.total.size + allowance);
    while (extended.total.fits(max)) {
      chosen = { removed, added };
      if (added === optional.length) return { chosen };
      extended.total.add(optional[added++]);
    }
    if (
      removed === cuts.count ||
      (chosen && base.total.size + allowance <= limit && extended.total.people <= maxPeople)
    )
      break;
    base.drop(removed);
    extended.drop(removed);
  }
  return { chosen, fallback };
}

export function select<T>(cards: Card[], extra: ReturnType<typeof extend>, scale: Scale<T>) {
  const { measure } = scale;
  const base = measure(cards);
  const full = measure(extra.topics, extra.pulse);
  const complete = checked(full, Math.min(limit, base.size + allowance));
  if (complete) return complete;
  const cuts = history(cards);
  const { topics, pulse, details, subscriptions } = extra;
  const subscribers = detach(subscriptions).toSorted((a, b) => b.at - a.at);
  const marks = [...details].toReversed().map(([seq, groups]) => ({ seq, entries: detach(groups) }));
  const [latest, ...older] = activityItems(pulse);
  const empty = recent(pulse, pulse.rows.length);
  const preferred = latest ? [latest, ...subscribers] : subscribers;
  const { chosen, fallback } = choose(ledger(cards, cuts, scale), ledger(topics, cuts, scale, empty), preferred, cuts);
  if (!chosen) return fallback === undefined ? undefined : checked(measure(cuts.retain(cards, fallback)), limit);
  const kept = cuts.retain(topics, chosen.removed);
  const plain = chosen.removed ? measure(cuts.retain(cards, chosen.removed)) : base;
  const max = Math.min(limit, plain.size + allowance);
  const total = meter(measure(kept, empty), scale.weigh);
  const ids = marks
    .filter(({ seq }) => cuts.rank(seq) >= chosen.removed)
    .flatMap(({ entries }) => entries)
    .toSorted((a, b) => Number(b.kind === "votes") - Number(a.kind === "votes") || b.at - a.at);
  const priority = chosen.added && (base.size + allowance > limit || Object.keys(full.people).length > maxPeople);
  const rows = latest && !priority ? [...subscribers, latest] : preferred;
  let removed = pulse.rows.length;
  for (const option of [...rows, ...ids, ...older]) {
    total.add(option);
    if (!total.fits(max)) break;
    if (option.rows) option.rows.push(option.item);
    else removed--;
  }
  return checked(measure(kept, recent(pulse, removed)), max);
}
