import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { feedback, findPost, mark, noteVersion, Reach, reach, storedPost, tags } from "./controls.ts";
import {
  append,
  checked,
  draft,
  look,
  paired,
  type Post,
  PostID,
  pulse,
  Quotes,
  reaction,
  Seq,
  Vote,
} from "./events.ts";
import { display, Name, Offset, shown, strict, text } from "./policy.ts";
import { Reactions, Votes } from "./rpc.ts";
import { type Access, byline, current, page, pageSize, result, type View, write } from "./store.ts";
import { live, tagged, type Topic } from "./topics.ts";

export const discussion = { ...draft, reply: Schema.optionalKey(PostID) };
const create = Schema.Struct({ topic: Name, ...discussion }).check(paired);
const target = { topic: Name, post: PostID };
export const Input = strict(
  Schema.Struct({
    topic: Schema.optionalKey(Name),
    search: Schema.optionalKey(text(160)),
    thread: Schema.optionalKey(PostID),
    offset: Offset,
    post: Schema.optionalKey(create),
    react: Schema.optionalKey(Schema.Struct({ ...target, ...reaction })),
    vote: Schema.optionalKey(Schema.Struct({ ...target, vote: Vote })),
    remove: Schema.optionalKey(PostID),
    join: Schema.optionalKey(Name),
    leave: Schema.optionalKey(Name),
  }).check(
    Schema.makeFilter(
      (value) =>
        !(value.post || value.remove || value.join || value.leave || value.react || value.vote) ||
        Object.keys(value).length === 1 ||
        "Pass post, remove, join, leave, react or vote alone.",
    ),
    Schema.makeFilter((value) => !value.thread || !!value.topic || "Give the topic with thread."),
  ),
);

export const messages = {
  reach: Reach,
  rows: Schema.Array(
    Schema.Struct({
      ...byline,
      ...shown,
      ...draft,
      topic: Name,
      id: Schema.optionalKey(PostID),
      seq: Schema.optionalKey(Seq),
      reply: Schema.optionalKey(Seq),
      text: Schema.optionalKey(Schema.String),
      votes: Votes,
      reactions: Reactions,
      quotes: Quotes,
    }),
  ),
};
export const Output = Schema.Struct({
  ...result,
  ...messages,
  status: Schema.Literals(["topics", "posts", "posted", "removed", "joined", "left", "not found", "reacted", "voted"]),
});

function show({ visible, topics }: View, { session: author, topic, at, data, seq }: Post, latest = false) {
  const { to, ...body } = data;
  return {
    author,
    topic,
    ...display(topic, topics.get(topic)!.kind),
    at: new Date(at).toISOString(),
    title: visible.get(author)!.title,
    ...(!latest && { ...body, id: data.id ?? seq, seq, ...tagged(to, visible) }),
  };
}

function parent(view: View, topic: Topic, { reply, on }: typeof create.Type): Pick<Post["data"], "reply" | "on"> {
  const root = reply ? findPost(topic, reply) : undefined;
  if (reply && (!root || root.data.reply)) throw new Error("Reply to the first post in the discussion.");
  const thread = root ? { reply: root.seq } : {};
  if (topic.kind !== "board" || !topic.note) {
    if (on) throw new Error("Only board comments take a note version.");
    return thread;
  }
  const version = root?.data.on ?? on ?? topic.note.seq;
  if (on && on !== version) throw new Error("Reply on the same note as the first comment.");
  return { ...thread, on: noteVersion(view, topic, version).seq };
}

export async function post(here: Access, input: typeof create.Type, board = false) {
  const { space, author: session } = here;
  const { topic, on, reply, ...body } = input;
  const targets = body.to && (await tags(here, body.to));
  const sent = await write(
    here,
    (view, db, host) => {
      const { now: at, events } = view;
      const found = view.topics.get(topic);
      if (!found || !live(found, at) || (board && (found.kind !== "board" || !found.note)))
        throw new Error("No open topic of that kind.");
      for (const [id, recipient] of targets ?? []) {
        const person = view.visible.get(id);
        if (!person || person.closed || recipient.directory !== person.directory)
          throw new Error("Tag target unavailable.");
      }
      const stamp = { space, session, topic, at };
      const data: Post["data"] = { ...body, ...parent(view, found, input) };
      if (!found.members.has(session)) append(db, { ...stamp, kind: "join", data: { why: "post" } });
      const added = { ...stamp, kind: "post" as const, data };
      const row = { ...added, seq: append(db, added) };
      pulse(db, { ...stamp, life: found.life, act: data.on ? "comment" : "post" });
      const receipt = page(space, "posted", [{ ...show(view, row), ...checked(host, space, row) }]);
      return { row, events, receipt };
    },
    [...(body.to ?? [])],
    topic,
  );
  return { ...sent.receipt, ...(await reach(here, sent.row, sent.events)) };
}

function change(here: Access, { remove, join, leave }: typeof Input.Type) {
  const { space, author: session } = here;
  return write(
    here,
    (view, db) => {
      const { topics, now: at } = view;
      if (remove) {
        const row = [...topics.values()]
          .flatMap((topic) => topic.posts)
          .find((item) => item.session === session && (item.seq === remove || item.data.id === remove));
        if (!row) return page(space, "not found", []);
        append(db, { space, topic: row.topic, session, at, kind: "remove", data: { seq: row.seq } });
        return page(space, "removed", []);
      }
      const topic = join ?? leave!;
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
      if (!found.members.has(session)) append(db, { ...stamp, kind: "join", data: { why: "self" } });
      return page(space, "joined", []);
    },
    [],
    join ?? leave,
  );
}

function threadRoot(view: View, topic: string, id: typeof PostID.Type) {
  const root = storedPost(view.events, topic, id);
  if (!root || !view.visible.has(root.session)) throw new Error("Discussion not found.");
  return root.data.reply ?? root.seq;
}

export async function run(here: Access, input: typeof Input.Type): Promise<typeof Output.Type> {
  if (input.post) return post(here, input.post);
  const action = input.react ?? input.vote;
  if (action) {
    await mark(here, action);
    return page(here.space, "vote" in action ? "voted" : "reacted", []);
  }
  if (input.remove || input.join || input.leave) return change(here, input);
  return read(here, input);
}

function read(here: Access, { topic, thread, search, offset = 0 }: typeof Input.Type) {
  const view = current(here);
  const root = thread && threadRoot(view, topic!, thread);
  const latest = !topic && !search;
  const query = search?.toLowerCase();
  const rows = [...view.topics.values()]
    .filter((entry) => !topic || entry.name === topic)
    .flatMap(({ posts }) => (latest ? posts.slice(0, 1) : posts))
    .filter((row) => !root || row.seq === root || row.data.reply === root)
    .filter(({ data }) => !query || data.text.toLowerCase().includes(query))
    .toSorted((a, b) => b.seq - a.seq);
  if (latest)
    return page(
      here.space,
      "topics",
      rows.map((row) => show(view, row, true)),
      offset,
    );
  const marks = feedback(view.events, view.visible);
  const matches = rows.map((row) => ({ ...show(view, row), ...marks(row.seq, row.data.idea) }));
  const found = opened(here.file, (host) => {
    for (let i = offset; i < Math.min(rows.length, offset + pageSize); i++)
      Object.assign(matches[i], checked(host, here.space, rows[i]));
    return page(here.space, "posts", matches, offset);
  });
  look(here, "channel", topic && view.topics.has(topic) ? [topic] : found.rows.map((row) => row.topic));
  return found;
}
