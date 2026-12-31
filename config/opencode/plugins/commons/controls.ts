import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { RootID } from "../focus/rpc.ts";
import { append, type Note, type Post, type PostID, pulse, type Stored } from "./events.ts";
import { classify, type Space } from "./policy.ts";
import { type Access, page, type View, write } from "./store.ts";
import { live, type Person, type Topic } from "./topics.ts";

type Subscription = Extract<Stored, { kind: "subscribe" }>;
type Visible = ReadonlyMap<string, Person>;
type Recipient = Person & { space: Space };
type Cause = ({ kind: "subscription" } & Subscription["data"]) | { kind: "tag" };
const Loudness = Schema.Literals(["quiet", "wake", "interrupt"]);
export type Target = { session: string; cause: Cause; loudness: typeof Loudness.Type };
export const Reach = Schema.optionalKey(
  Schema.Array(Schema.Struct({ session: RootID, loudness: Loudness, reason: Schema.optionalKey(Schema.String) })),
);

export function subscriptions(events: readonly Stored[], at = 0) {
  const current = new Map<string, Subscription>();
  let until = Infinity;
  for (const row of events) {
    if (row.kind === "open" || row.kind === "close") {
      current.clear();
      until = Infinity;
    }
    if (row.kind === "note") {
      if (until <= row.at) current.clear();
      until = row.data.until;
    }
    if (row.kind !== "subscribe" && row.kind !== "unsubscribe") continue;
    const key = `${row.session}:${row.data.post ?? ""}`;
    if (row.kind === "subscribe") current.set(key, row);
    else current.delete(key);
  }
  if (at >= until) return [];
  return [...current.values()].toSorted((a, b) => b.at - a.at || b.seq - a.seq);
}

function levelOf(row: Note | Post, data: Subscription["data"]): Target["loudness"] | undefined {
  if (data.post && (row.kind !== "post" || data.post !== row.data.reply)) return;
  const { level } = row.data;
  if (!level && data.levels === "important") return;
  if (!data.bell || !level) return "quiet";
  return level === "urgent" ? "interrupt" : "wake";
}

function matching(row: Note | Post, events: readonly Stored[], now: number, open: (id: string) => boolean) {
  const history = events.filter(
    (event) =>
      event.topic === row.topic &&
      event.space === row.space &&
      (event.kind === "note" ||
        event.kind === "open" ||
        event.kind === "close" ||
        ((event.kind === "subscribe" || event.kind === "unsubscribe") && open(event.session))),
  );
  const prior = subscriptions(
    history.filter((event) => event.seq < row.seq),
    row.at,
  );
  const changes = history.filter((event) => event.seq > row.seq);
  const current = changes.length ? subscriptions(history, now) : prior;
  return prior.flatMap(({ session, data }): Target[] => {
    const before = levelOf(row, data);
    if (!before) return [];
    const same = (sub: Subscription) => sub.session === session && sub.data.post === data.post;
    const latest = changes.length ? current.find(same) : { data };
    if (!latest) return [];
    const loudness = levelOf(row, latest.data);
    if (!loudness) return [];
    let quiet = before === "quiet";
    for (const event of changes) {
      if (event.session !== session) continue;
      if (event.kind === "unsubscribe" && event.data.post === data.post) return [];
      if (event.kind === "subscribe" && same(event) && !event.data.bell) quiet = true;
    }
    return [{ session, loudness: quiet ? "quiet" : loudness, cause: { kind: "subscription", ...latest.data } }];
  });
}

export function audience(
  row: Stored,
  events: readonly Stored[],
  eligible: ReadonlyMap<string, Recipient>,
  now = row.at,
): Target[] {
  if ((row.kind !== "note" && row.kind !== "post") || row.unrated) return [];
  const matches = new Map<string, Target>();
  const open = (id: string) => {
    const person = eligible.get(id);
    return id !== row.session && person?.space === row.space && !person.closed;
  };
  for (const target of matching(row, events, now, open)) {
    const { session, loudness } = target;
    const previous = matches.get(session);
    if (previous && (previous.loudness !== "quiet" || loudness === "quiet")) continue;
    matches.set(session, target);
  }
  if (row.kind === "post")
    for (const session of row.data.to ?? [])
      if (open(session)) matches.getOrInsert(session, { session, loudness: "quiet", cause: { kind: "tag" } });
  return [...matches.values()];
}

export async function recipients(visible: Visible, signal: AbortSignal) {
  const eligible = new Map<string, Recipient>();
  const groups = Map.groupBy(
    [...visible.values()].filter((person) => !person.closed),
    (person) => person.directory,
  );
  await Promise.all(
    [...groups].map(async ([directory, sessions]) => {
      const space = await classify(directory, signal).catch(() => undefined);
      if (space) for (const person of sessions) eligible.set(person.id, { ...person, space });
    }),
  );
  return eligible;
}

export function findPost(topic: Topic, id: typeof PostID.Type) {
  return topic.posts.find((row) => row.seq === id || row.data.id === id);
}

export function noteVersion(view: View, topic: Topic, seq: number) {
  const note = view.events.find((row) => row.seq === seq && row.topic === topic.name);
  if (note?.kind !== "note" || !view.visible.has(note.session)) throw new Error("Note version not found.");
  return note;
}

type Scope = { name: string; post?: typeof PostID.Type };
type Settings = { reason: string; levels?: Subscription["data"]["levels"]; bell?: boolean };

function discussion(topic: Topic, { events, visible }: View, scope: Scope) {
  if (!scope.post) return;
  const root = "reason" in scope ? findPost(topic, scope.post) : storedPost(events, scope.name, scope.post);
  if (!root || !visible.has(root.session) || root.data.reply)
    throw new Error("Give the first post in an open discussion.");
  return root;
}

export function follow(here: Access, scope: Scope | (Scope & Settings)) {
  const { space, author: session } = here;
  const { name: topic } = scope;
  return write(
    here,
    (view, db) => {
      const { topics, now: at, events } = view;
      const found = topics.get(topic);
      if (!found || !live(found, at)) throw new Error("No open topic.");
      const settings = "reason" in scope ? scope : undefined;
      const root = discussion(found, view, scope);
      const stamp = { space, session, topic, at };
      const data = root ? { post: root.seq } : {};
      if (settings) {
        const { reason, levels = "all", bell } = settings;
        append(db, { ...stamp, kind: "subscribe", data: { ...data, reason, levels, ...(bell && { bell }) } });
      } else {
        if (!subscriptions(events, at).some((row) => row.session === session && row.data.post === data.post))
          return page(space, "not found", []);
        append(db, { ...stamp, kind: "unsubscribe", data });
      }
      pulse(db, { ...stamp, life: found.life, act: settings ? "subscribe" : "unsubscribe", peer: root?.session });
      return page(space, settings ? "subscribed" : "unsubscribed", []);
    },
    [],
    topic,
  );
}

type Mark = Extract<Stored, { kind: "react" | "vote" }>;
type Reaction = Omit<Extract<Mark, { kind: "react" }>["data"], "seq">;
type Vote = Extract<Mark, { kind: "vote" }>["data"]["vote"];
type Action =
  | ({ name: string; note: number } & Reaction)
  | ({ topic: string; post: typeof PostID.Type } & (Reaction | { vote: Vote }));

export function storedPost(events: Stored[], topic: string, id: typeof PostID.Type) {
  return events.find(
    (row): row is Post => row.topic === topic && row.kind === "post" && (row.seq === id || row.data.id === id),
  );
}

export function mark(here: Access, action: Action) {
  const name = "name" in action ? action.name : action.topic;
  const { space, author: session } = here;
  return write(
    here,
    (view, db) => {
      const topic = view.topics.get(name);
      if (!topic || !live(topic, view.now)) throw new Error("No open topic.");
      const message = "note" in action ? noteVersion(view, topic, action.note) : findPost(topic, action.post);
      if (!message) throw new Error("Post not found.");
      const stamp = { space, session, topic: name, at: view.now };
      if ("vote" in action) {
        if (message.kind !== "post" || !message.data.idea) throw new Error("Only ideas take advisory votes.");
        append(db, { ...stamp, kind: "vote", data: { post: message.seq, vote: action.vote } });
      } else {
        const { what, undo } = action;
        append(db, { ...stamp, kind: "react", data: { seq: message.seq, what, ...(undo && { undo }) } });
      }
      pulse(db, { ...stamp, life: topic.life, act: "vote" in action ? "vote" : "react", peer: message.session });
    },
    [],
    name,
  );
}

export function effects(db: Database, visible: Visible, life: number) {
  const counts = { woke: 0, interrupted: 0 };
  const rows = db.query<{ session: string; peer: string; effect: "woke" | "interrupted" }, [number]>(
    `SELECT a.session,e.session AS peer,a.effect FROM alert a JOIN event e ON e.seq=a.seq
      WHERE a.life=? AND a.delivered IS NOT NULL AND a.effect IS NOT NULL`,
  );
  for (const row of rows.iterate(life)) {
    if (!visible.has(row.session) || !visible.has(row.peer)) continue;
    counts[row.effect]++;
  }
  return counts;
}

export function audit(events: Stored[], visible: Visible, alerts: ReturnType<typeof effects>) {
  const levels = { standard: 0, important: 0, urgent: 0, ...alerts };
  const posts = new Set<number>();
  for (const row of events) {
    if (!visible.has(row.session)) continue;
    if (row.kind === "post") posts.add(row.seq);
    if ((row.kind === "note" || row.kind === "post") && !row.unrated) levels[row.data.level ?? "standard"]++;
  }
  const rows = subscriptions(events).flatMap(({ session: id, at, data }) =>
    visible.get(id)?.closed === false && (!data.post || posts.has(data.post))
      ? [{ id, at: new Date(at).toISOString(), ...data }]
      : [],
  );
  return { levels, subscribers: { total: rows.length, people: new Set(rows.map((row) => row.id)).size, rows } };
}

type Track = (kind: "votes" | "reactions", ids: string[], times: number[]) => void;
export function feedback(events: Stored[], visible: Visible, track?: Track) {
  const reactions = new Map<number, Map<string, Map<string, number>>>();
  const votes = new Map<number, Map<string, { vote: Vote; at: number }>>();
  for (const { session, at, kind, data } of events) {
    if (!visible.has(session)) continue;
    if (kind === "react") {
      const group = reactions.getOrInsertComputed(data.seq, () => new Map());
      const ids = group.getOrInsertComputed(data.what, () => new Map());
      if (data.undo) ids.delete(session);
      else ids.set(session, at);
    }
    if (kind === "vote") {
      const group = votes.getOrInsertComputed(data.post, () => new Map());
      if (data.vote === "clear") group.delete(session);
      else group.set(session, { vote: data.vote, at });
    }
  }
  const recent = (kind: "votes" | "reactions", rows: [string, number][]) => {
    const sorted = rows
      .toReversed()
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, kind === "votes" ? 100 : 20);
    const ids = sorted.map(([id]) => id);
    track?.(
      kind,
      ids,
      sorted.map(([, at]) => at),
    );
    return ids;
  };
  return (seq: number, idea?: boolean) => {
    const marks = [...(reactions.get(seq) ?? [])]
      .filter(([, ids]) => ids.size)
      .slice(0, 8)
      .map(([what, ids]) => ({ what, total: ids.size, ids: recent("reactions", [...ids]) }));
    const result = marks.length ? { reactions: marks } : {};
    if (!idea) return result;
    const ballots = [...(votes.get(seq) ?? [])];
    const direction = (side: Vote) =>
      ballots.flatMap(([id, row]): [string, number][] => (row.vote === side ? [[id, row.at]] : []));
    const up = direction("up");
    const down = direction("down");
    return {
      ...result,
      votes: { up: recent("votes", up), down: recent("votes", down), up_total: up.length, down_total: down.length },
    };
  };
}
