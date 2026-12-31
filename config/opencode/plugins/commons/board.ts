import { Schema } from "effect";
import { RootID } from "../focus/rpc.ts";
import { opened } from "../mail/store.ts";
import { maintainer, standsBy } from "../sessions/roles.ts";
import { append, checked, Distinct, fields, Headline, look, type Note, Quotes, Rank, Tagline } from "./events.ts";
import {
  classify,
  display,
  Kind,
  Name,
  Offset,
  overlaps,
  Push,
  Repo,
  resolve,
  Scope,
  shown,
  similar,
  strict,
} from "./policy.ts";
import {
  type Access,
  age,
  byline,
  current,
  day,
  history,
  page,
  result as envelope,
  type View,
  write,
} from "./store.ts";
import { Entry, Heard, heard } from "./timeline.ts";
import { blocked, canRank, live, member, parks, people, ranking, type Topic } from "./topics.ts";

const Draft = Schema.Struct({
  ...fields,
  name: Name,
  kind: Schema.optionalKey(Kind),
  tagline: Schema.optionalKey(Tagline),
  distinct: Schema.optionalKey(Distinct),
  headline: Schema.optionalKey(Headline),
  until: Schema.Union([Schema.Int, Schema.String.check(Schema.isMaxLength(64))]),
  repos: Schema.optionalKey(Schema.Array(Repo).check(Schema.isBetweenLength(1, 6))),
  rank: Rank,
  minor: Schema.optionalKey(Schema.Boolean),
});
type Draft = typeof Draft.Type;

export const Input = strict(
  Schema.Struct({
    name: Schema.optionalKey(Name),
    push: Schema.optionalKey(Push),
    history: Schema.optionalKey(Name),
    offset: Offset,
    post: Schema.optionalKey(Draft),
    keep: Schema.optionalKey(Schema.Struct({ name: Name, to: RootID })),
    clear: Schema.optionalKey(Name),
  }).check(
    Schema.makeFilter(
      (value) =>
        !(value.post || value.clear || value.keep) ||
        Object.keys(value).length === 1 ||
        "Pass post, keep or clear alone.",
    ),
    Schema.makeFilter(
      (value) => [value.name, value.push, value.history].filter(Boolean).length < 2 || "Read by name, push or history.",
    ),
  ),
);

const none = "none posted, which doesn’t mean clear";
const state = Schema.Literals(["current", "expired"]);
const advisory = Schema.Struct({
  ...byline,
  ...shown,
  ...fields,
  name: Name,
  until: Schema.String,
  repos: Schema.Array(Repo),
  rank: Rank,
  state,
});
const memberFields = { id: RootID, title: Schema.NullOr(Schema.String) };
const summary = Schema.Struct({
  ...shown,
  name: Name,
  tagline: Schema.optionalKey(Tagline),
  keeper: Schema.Struct({ ...memberFields, closed: Schema.Boolean }),
  headline: Schema.optionalKey(Headline),
  age: Schema.String,
  until: Schema.optionalKey(Schema.String),
  state,
  members: Schema.Int,
  blocked: Schema.Int,
  newPosts: Schema.Int,
  rank: Rank,
  note: Schema.optionalKey(Schema.Struct({ ...advisory.fields, seq: Schema.Int, quotes: Quotes })),
  followers: Schema.optionalKey(Schema.Array(Schema.Struct({ ...memberFields, heard: Schema.optionalKey(Heard) }))),
  waiting: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...memberFields,
        on: Schema.optionalKey(RootID),
        condition: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
export const Output = Schema.Union([
  Schema.Struct({
    ...envelope,
    status: Schema.Literals([
      "posted",
      "posted with overlap",
      "cleared",
      "kept",
      "not found",
      "current advisories",
      none,
      "couldn't check",
    ]),
    rows: Schema.Array(advisory),
  }),
  Schema.Struct({ ...envelope, status: Schema.Literals(["topics", "topic"]), rows: Schema.Array(summary) }),
  Schema.Struct({ ...envelope, status: Schema.Literal("history"), rows: Schema.Array(Entry) }),
]);

function expiry(until: Draft["until"], now: number) {
  const issue = "Give until as an ISO time with zone or Unix ms, in the future and at most seven days away.";
  let end;
  try {
    end = typeof until === "number" ? until : Temporal.Instant.from(until).epochMilliseconds;
  } catch {
    throw new Error(issue);
  }
  if (end <= now || end > now + 7 * day) throw new Error(issue);
  return end;
}

async function personal({ file, signal }: Access, ids: string[]) {
  const visible = opened(file, (host) => people(host, [], ids));
  await Promise.all(
    [...visible].map(async ([id, person]) => {
      if (person.closed || (await classify(person.directory, signal).catch(() => undefined)) !== "personal")
        visible.delete(id);
    }),
  );
  signal.throwIfAborted();
  return visible;
}

type Reading = View & Pick<Draft, "rank">;
async function reading(here: Access, name?: string): Promise<Reading> {
  const view = current(here);
  if (here.space !== "personal" || (name && name !== "urgent")) return view;
  const topic = view.topics.get("urgent");
  const ids = topic?.note?.data.rank;
  if (!topic || !ids || !live(topic, view.now)) return view;
  const visible = await personal(here, [topic.keeper.id, ...ids]);
  return { ...view, rank: ranking(topic, view.events, visible, Date.now()) };
}

function report(
  { visible, now, topics, rank }: Reading,
  { topic: name, session: author, at, data }: Note,
  kind = topics.get(name)!.kind,
): typeof advisory.Type {
  const { text, source, sooner, until, repos } = data;
  return {
    name,
    ...display(name, kind),
    author,
    title: visible.get(author)!.title,
    text,
    source,
    ...(sooner && { sooner }),
    at: new Date(at).toISOString(),
    until: new Date(until).toISOString(),
    state: until > now ? "current" : "expired",
    ...(name === "urgent" && rank && { rank }),
    repos: repos.map(({ key, ...repo }) => repo),
  };
}

function matches(view: Reading, scopes: readonly (typeof Scope.Type)[], except?: string) {
  return [...view.topics.values()]
    .flatMap(({ note }) =>
      note &&
      note.session !== except &&
      note.data.until > view.now &&
      note.data.repos.some((a) => scopes.some((b) => overlaps(a, b)))
        ? [note]
        : [],
    )
    .toSorted((a, b) => b.seq - a.seq)
    .map((row) => report(view, row));
}

function posting(view: View, { name, kind, distinct }: Draft) {
  const topic = view.topics.get(name);
  if (topic) {
    if (topic.keeper.id !== view.actor.id)
      throw new Error("Only the keeper can rewrite the note. Use channel.post for discussion.");
    if (kind && kind !== topic.kind) throw new Error("A topic's kind can't change. Omit kind on a rewrite.");
    return topic;
  }
  if (!standsBy(view.actor.role)) throw new Error("Only an active Owner, PM or Maintainer can open a topic.");
  if (view.events.some((event) => event.topic === name)) throw new Error("Topic unavailable.");
  if (!kind) throw new Error('Add kind to open a topic: "board" for a notice or "channel" for ongoing discussion.');
  const near = [...view.topics.values()].find((other) => live(other, view.now) && similar(other.name, name));
  if (near && !distinct)
    throw new Error(
      `Similar topic: ${near.name} — ${near.tagline ?? "no tagline yet"}. Use it or add distinct explaining the difference.`,
    );
  return { kind, tagline: undefined };
}

async function post(here: Access, draft: Draft, repos: readonly (typeof Scope.Type)[]) {
  const { space, author: session } = here;
  const { name, kind: requested, tagline, distinct, headline, until, repos: inputs, ...body } = draft;
  const ids = body.rank ? [session, ...body.rank] : [];
  const eligible = body.rank && (await personal(here, ids));
  return write(
    here,
    (view, db) => {
      const { now: at } = view;
      const { kind, tagline: existing } = posting(view, draft);
      if (eligible) {
        if (!canRank(space, name, kind, view.actor))
          throw new Error("Only the PM keeping personal #urgent can set rank.");
        const invalid = ids.some((id) => {
          const person = view.visible.get(id);
          return !person || person.closed || person.directory !== eligible.get(id)?.directory;
        });
        if (invalid) throw new Error("Rank needs visible, open personal top-level sessions.");
      }
      if (!headline)
        throw new Error("Add headline to post. Also add tagline for a new topic or one missing its tagline.");
      const stamp = { space, topic: name, session, at };
      const data = { ...body, headline, until: expiry(until, at), repos };
      if (!existing) {
        if (!tagline) throw new Error("Add tagline to post to say what this topic covers.");
        if (view.reusable.has(name)) append(db, { ...stamp, kind: "close", data: { why: "expired" } });
        append(db, { ...stamp, kind: "open", data: { kind, tagline, ...(distinct && { distinct }) } });
      } else if (tagline && tagline !== existing)
        throw new Error("This topic already has a tagline. Omit tagline when rewriting the note.");
      const added = { ...stamp, kind: "note" as const, data };
      const seq = append(db, added);
      const others = matches(view, repos, session).filter((row) => row.name !== name);
      const { next, ...receipt } = page(space, others.length ? "posted with overlap" : "posted", [
        report({ ...view, rank: body.rank }, { ...added, seq }, kind),
        ...others,
      ]);
      return receipt;
    },
    ids,
  );
}

async function transfer(here: Access, name: string, to?: string) {
  const { file, space, signal, author: session } = here;
  const target = to && opened(file, (host) => people(host, [], [to]).get(to));
  const issue = "Give the session ID of an active Owner, PM or Maintainer in this space.";
  if (to && (!target || !standsBy(target.role) || (await classify(target.directory, signal)) !== space))
    throw new Error(issue);
  return write(
    here,
    ({ topics, visible, actor, now: at }, db) => {
      const topic = topics.get(name);
      if (!topic) return page(space, "not found", []);
      const { keeper } = topic;
      const taking =
        (keeper.closed || !live(topic, at)) && to === session && standsBy(actor.role) && !maintainer(actor.role);
      if (keeper.id !== session && !taking)
        throw new Error(
          "Only the keeper can hand over or clear. If it closed or the note expired, an Owner or PM can use keep with its own ID.",
        );
      const stamp = { space, topic: name, session, at };
      if (to && target) {
        const next = visible.get(to);
        if (!next || !standsBy(next.role) || next.directory !== target.directory) throw new Error(issue);
        if (keeper.id !== to) append(db, { ...stamp, kind: "keep", data: { to } });
        return page(space, "kept", []);
      }
      append(db, { ...stamp, kind: "close", data: {} });
      return page(space, "cleared", []);
    },
    to ? [to] : [],
  );
}

function details(here: Access, view: Reading, topic: Topic) {
  const { note } = topic;
  return opened(here.file, (host) => {
    host.run("BEGIN");
    const latest = heard(host, here.space, topic);
    const followers = [];
    for (const id of topic.members.keys()) {
      const last = latest.get(id);
      followers.push({ ...member(view.visible.get(id)!), ...(last && { heard: last }) });
    }
    return {
      followers,
      ...(note && { note: { ...report(view, note), seq: note.seq, ...checked(host, here.space, note) } }),
    };
  });
}

async function list(here: Access, name?: string, offset?: number) {
  const view = await reading(here, name);
  const { now } = view;
  const blocks = await parks(here, view.visible);
  const topics = [...view.topics.values()]
    .filter((topic) => !name || name === topic.name)
    .toSorted((a, b) => Number(live(b, now)) - Number(live(a, now)) || b.at - a.at);
  const rows: (typeof summary.Type)[] = [];
  for (const topic of topics) {
    const { note, tagline, keeper, members, posts } = topic;
    const waiting = blocked(view.visible, topic, blocks);
    rows.push({
      name: topic.name,
      ...display(topic.name, topic.kind),
      ...(tagline && { tagline }),
      keeper: { ...member(keeper), closed: keeper.closed },
      ...(note?.data.headline && { headline: note.data.headline }),
      age: age(now - topic.at),
      state: live(topic, now) ? "current" : "expired",
      ...(note && { until: new Date(note.data.until).toISOString() }),
      members: members.size,
      blocked: waiting.length,
      newPosts: posts.filter((row) => row.seq > (note?.seq ?? 0)).length,
      ...(!name && topic.name === "urgent" && view.rank && { rank: view.rank }),
      ...(name && { ...details(here, view, topic), waiting }),
    });
  }
  const result = page(here.space, name ? "topic" : "topics", rows, offset);
  if (name && result.rows.length) look(here, "board", [name]);
  return result;
}

export async function run(here: Access, input: typeof Input.Type): Promise<typeof Output.Type> {
  const { space, signal } = here;
  if (input.push) {
    try {
      const scope = await resolve(input.push, space, signal);
      const rows = matches(await reading(here), [scope]);
      const result = page(space, rows.length ? "current advisories" : none, rows, input.offset);
      look(
        here,
        "push",
        result.rows.map((row) => row.name),
      );
      return result;
    } catch {
      return page(space, "couldn't check", []);
    }
  }
  if (input.history) {
    const result = history(here.file, space, input.history, input.offset);
    if (result.rows.length) look(here, "board", [input.history]);
    return result;
  }
  if (input.clear) return transfer(here, input.clear);
  if (input.keep) return transfer(here, input.keep.name, input.keep.to);
  if (input.post) {
    const repos = await Promise.all((input.post.repos ?? []).map((repo) => resolve(repo, space, signal)));
    return post(here, input.post, repos);
  }
  return list(here, input.name, input.offset);
}
