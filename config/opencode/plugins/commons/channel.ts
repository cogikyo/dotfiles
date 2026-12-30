import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { append, checked, draft, ID, look, type Post, Quotes } from "./events.ts";
import { display, Name, Offset, shown, strict, text } from "./policy.ts";
import { type Access, byline, current, page, pageSize, result, type View, write } from "./store.ts";
import { live } from "./topics.ts";

const PostID = Schema.Union([ID, Schema.Int.check(Schema.isGreaterThan(0))]);
export const Input = strict(
  Schema.Struct({
    topic: Schema.optionalKey(Name),
    search: Schema.optionalKey(text(160)),
    offset: Offset,
    post: Schema.optionalKey(Schema.Struct({ topic: Name, ...draft })),
    remove: Schema.optionalKey(PostID),
    join: Schema.optionalKey(Name),
    leave: Schema.optionalKey(Name),
  }).check(
    Schema.makeFilter(
      (value) =>
        !(value.post || value.remove || value.join || value.leave) ||
        Object.keys(value).length === 1 ||
        "Pass post, remove, join or leave alone.",
    ),
  ),
);

export const Output = Schema.Struct({
  ...result,
  status: Schema.Literals(["topics", "posts", "posted", "removed", "joined", "left", "not found"]),
  rows: Schema.Array(
    Schema.Struct({
      ...byline,
      ...shown,
      topic: Name,
      id: Schema.optionalKey(PostID),
      text: Schema.optionalKey(Schema.String),
      state: draft.state,
      quotes: Quotes,
    }),
  ),
});

function show({ visible, topics }: View, { session: author, topic, at, data, seq }: Post, latest = false) {
  return {
    author,
    topic,
    ...display(topic, topics.get(topic)!.kind),
    at: new Date(at).toISOString(),
    title: visible.get(author)!.title,
    ...(!latest && { ...data, id: data.id ?? seq }),
  };
}

function change(here: Access, { post, remove, join, leave }: typeof Input.Type) {
  const { space, author: session } = here;
  return write(here, (view, db, host) => {
    const { topics, now: at } = view;
    if (remove) {
      const row = [...topics.values()]
        .flatMap((topic) => topic.posts)
        .find((item) => item.session === session && (item.data.id ?? item.seq) === remove);
      if (!row) return page(space, "not found", []);
      append(db, { space, topic: row.topic, session, at, kind: "remove", data: { seq: row.seq } });
      return page(space, "removed", []);
    }
    const topic = post?.topic ?? join ?? leave!;
    const found = topics.get(topic);
    const stamp = { space, session, topic, at };
    if (leave) {
      if (!found?.members.has(session)) return page(space, "not found", []);
      append(db, { ...stamp, kind: "leave", data: { why: "self" } });
      return page(space, "left", []);
    }
    if (!found || !live(found, at))
      throw new Error(
        "No open topic. Ask its keeper to renew it or open one with board.post: name, kind, tagline, headline, text, source and until.",
      );
    if (!found.members.has(session)) append(db, { ...stamp, kind: "join", data: { why: post ? "post" : "self" } });
    if (!post) return page(space, "joined", []);
    const { topic: name, ...data } = post;
    const added = { ...stamp, kind: "post" as const, data };
    const seq = append(db, added);
    const row = { ...added, seq };
    return page(space, "posted", [{ ...show(view, row), ...checked(host, space, row) }]);
  });
}

export async function run(here: Access, input: typeof Input.Type): Promise<typeof Output.Type> {
  const { topic, search, offset = 0, post, remove, join, leave } = input;
  if (post || remove || join || leave) return change(here, input);
  const view = current(here);
  const latest = !topic && !search;
  const query = search?.toLowerCase();
  const rows = [...view.topics.values()]
    .filter((entry) => !topic || entry.name === topic)
    .flatMap(({ posts }) => (latest ? posts.slice(0, 1) : posts))
    .filter(({ data }) => !query || data.text.toLowerCase().includes(query))
    .toSorted((a, b) => b.seq - a.seq);
  if (latest)
    return page(
      here.space,
      "topics",
      rows.map((row) => show(view, row, true)),
      offset,
    );
  const matches = rows.map((row) => show(view, row));
  const found = opened(here.file, (host) => {
    for (let i = offset; i < Math.min(rows.length, offset + pageSize); i++)
      Object.assign(matches[i], checked(host, here.space, rows[i]));
    return page(here.space, "posts", matches, offset);
  });
  look(here, "channel", topic && view.topics.has(topic) ? [topic] : found.rows.map((row) => row.topic));
  return found;
}
