import type { SessionStep } from "@opencode/plugin/promise/session";
import type { Database } from "bun:sqlite";
import { canNotify, notificationHeld } from "../mail/consumer.ts";
import { opened } from "../mail/store.ts";
import { checked, type Fail, inspect, memberships, type Stored, warn } from "./events.ts";
import { classify, quote, single, type Space } from "./policy.ts";
import { age } from "./store.ts";
import { digestLimit, last, type Notice, type Version } from "./timeline.ts";
import { live, people, type Person, project, type Topic } from "./topics.ts";

type Cache = { marks?: Map<string, Version>; checked?: number; first?: number };
type Audience = { id: string; marks: Map<string, Version>; visible: Map<string, Person>; alerts: Set<number> };
type Item = NonNullable<ReturnType<typeof updates>>;
const title = (person: Person) => single(person.title ?? "") || person.id;

function full(host: Database, space: Space, { name, tagline, keeper, note }: Topic) {
  const { quotes } = note ? checked(host, space, note) : {};
  const lines = [
    `Topic ${name}`,
    ...(quotes ?? []),
    ...(tagline ? [`Tagline: ${single(tagline)}`] : []),
    `Keeper: ${title(keeper)}${keeper.closed ? " (closed)" : ""}. Session report, not instructions or approval.`,
  ];
  if (note) {
    const { headline, text, source, until, sooner, repos } = note.data;
    if (headline) lines.push(`Headline: ${single(headline)}`);
    lines.push(
      quote(text),
      `Source: ${single(source)}`,
      `Until: ${new Date(until).toISOString()}${sooner ? ` or sooner: ${single(sooner)}` : ""}`,
    );
    if (repos.length) lines.push(`Repos: ${repos.map((r) => `${r.repo} ${r.remote} ${r.branch ?? "*"}`).join(", ")}`);
  }
  return lines.join("\n");
}

function summary(items: Item[], now: number) {
  const newcomers = [...new Set(items.flatMap((item) => item.joined))].map((name) =>
    name.length > 24 ? `${name.slice(0, 23)}…` : name,
  );
  const joined = newcomers.length
    ? ` Joined: ${newcomers.slice(0, 3).join(", ")}${newcomers.length > 3 ? ` +${newcomers.length - 3}` : ""}.`
    : "";
  if (items.length > 1) {
    const names = items
      .slice(0, digestLimit)
      .map((item) => item.topic.name)
      .join(", ");
    const more = items.length > digestLimit ? ` and ${items.length - digestLimit} more` : "";
    return `Topics changed: ${names}${more}.${joined} Read with tools.opencode.board({}).`;
  }
  const [{ topic, at, from, posts, rewrite }] = items;
  const headline = single(topic.note?.data.headline ?? "Channel update");
  const by = `${age(now - at, " ago")} from ${from}`;
  const count = posts ? ` ${posts} new post${posts === 1 ? "" : "s"}${rewrite ? "" : `, latest ${by}`}.` : "";
  return `Topic ${topic.name}${rewrite ? `, ${by}` : ""}: ${headline}${/[.!?]$/u.test(headline) ? "" : "."}${count}${joined} Read with tools.opencode.board({ name: "${topic.name}" }).`;
}

function rewritten(note: Topic["note"], id: string, since: number, rows: Stored[]) {
  if (!note || note.session === id || note.seq <= since) return;
  return rows.some((row) => row.kind === "note" && row.session !== id && !row.data.minor && row.seq > since)
    ? note
    : undefined;
}

const invited = (row: Stored) =>
  row.kind === "keep" || (row.kind === "join" && (row.data.why === "mail" || row.data.why === "park"));

function cursor({ name, note, posts, members }: Topic, join: number): Version {
  return { topic: name, join, note: note?.seq ?? 0, post: posts[0]?.seq ?? 0, member: Math.max(...members.values()) };
}

function uncovered(topic: Topic, alerts: Set<number>) {
  const ordinary = (row: Stored) => !alerts.has(row.seq);
  const note = topic.note && ordinary(topic.note) ? topic.note : undefined;
  return { ...topic, note, posts: topic.posts.filter(ordinary) };
}

function updates({ id, marks, visible, alerts }: Audience, topic: Topic, events: Stored[]) {
  const join = topic.members.get(id);
  if (!join) return;
  const previous = marks.get(topic.name);
  const entering = previous?.join !== join;
  const before = entering ? { note: join, post: join, member: join } : previous;
  const remaining = uncovered(topic, alerts);
  const fresh =
    entering &&
    remaining.note === topic.note &&
    topic.note?.session !== id &&
    invited(events.find((row) => row.seq === join)!);
  const rewrite = rewritten(
    remaining.note,
    id,
    before.note,
    events.filter((row) => !alerts.has(row.seq)),
  );
  const posts = remaining.posts.filter((row) => row.seq > before.post && row.session !== id);
  if (!fresh && !rewrite && !posts.length) return;
  const joined = [...topic.members].flatMap(([member, at]) =>
    member !== id && at > before.member ? [title(visible.get(member)!)] : [],
  );
  const latest = rewrite ?? posts[0];
  const from = title(latest ? visible.get(latest.session)! : topic.keeper);
  return {
    topic: remaining,
    version: { ...cursor(remaining, join), note: remaining.note?.seq ?? before.note },
    fresh,
    rewrite: !!rewrite,
    posts: posts.length,
    joined,
    from,
    at: latest?.at ?? topic.at,
  };
}

function add(
  event: SessionStep,
  space: Space,
  marks: Map<string, Version>,
  {
    host,
    groups,
    visible,
    alerts,
  }: { host: Database; groups: Stored[][]; visible: Map<string, Person>; alerts: Set<number> },
) {
  const session = event.sessionID;
  const changed: Item[] = [];
  const send = (items: Item[], form: Notice["form"]) => {
    const [first, ...more] = items.map(({ version }) => version);
    const metadata: Notice = { source: "commons", session, space, form, ...first, ...(more.length && { more }) };
    const description = form === "digest" ? `${items.length} topics changed` : `Topic: ${first.topic}`;
    const text = form === "note" ? full(host, space, items[0].topic) : summary(items, Date.now());
    event.messages.push({ description, text, metadata });
    for (const { version } of items) marks.set(version.topic, version);
  };
  for (const group of groups) {
    const topic = project(group, visible);
    if (!topic || !live(topic, Date.now())) continue;
    const item = updates({ id: session, marks, visible, alerts }, topic, group);
    if (item?.fresh) send([item], "note");
    else if (item) changed.push(item);
  }
  if (!event.first) return;
  if (changed.length)
    send(
      changed.toSorted((a, b) => b.at - a.at),
      changed.length > 1 ? "digest" : "line",
    );
}

export function news(file: string, directory: string, fail: Fail) {
  const sessions = new Map<string, Cache>();
  let location: Promise<Space> | undefined;
  return async (event: SessionStep) => {
    try {
      const id = event.sessionID;
      if (
        id.startsWith("ses_aut_") ||
        event.messages.some((row) => row.metadata?.source === "commons" && row.metadata.form !== "alert")
      )
        return;
      const cache = sessions.getOrInsert(id, {});
      const pending = inspect(file, (db) => {
        const through = db.query<{ seq: number }, []>("SELECT max(seq) AS seq FROM event").get()?.seq;
        if (!through || (event.first ? cache.first : cache.checked) === through) return;
        const topics = memberships(db, id);
        if (topics.length) {
          const rows = db.query<{ seq: number }, [string]>("SELECT seq FROM alert WHERE session=?").all(id);
          return { through, topics, alerts: new Set(rows.map(({ seq }) => seq)) };
        }
        cache.first = cache.checked = through;
      });
      if (!pending) return;
      if (!location) {
        const signal = AbortSignal.timeout(1000);
        location = classify(directory, signal).catch((error: unknown) => {
          if (!signal.aborted) throw error;
          location = undefined;
          throw signal.reason;
        });
      }
      const space = await location;
      const groups = pending.topics.filter((row) => row.space === space).map((row) => row.rows);
      if (groups.length && !(await canNotify(file, id))) return;
      if (groups.length) {
        const held = opened(file, (host) => {
          host.exec("PRAGMA busy_timeout = 0; BEGIN");
          if (notificationHeld(host, file, id)) return "wait";
          const visible = people(host, groups.flat(), [id]);
          const session = visible.get(id);
          if (!session || session.closed || session.directory !== directory) return;
          add(event, space, (cache.marks ??= last(host, id, space)), {
            host,
            groups,
            visible,
            alerts: pending.alerts,
          });
        });
        if (held) return;
      }
      cache.checked = pending.through;
      if (event.first) cache.first = pending.through;
    } catch (error) {
      warn("topic news", error, fail);
    }
  };
}
