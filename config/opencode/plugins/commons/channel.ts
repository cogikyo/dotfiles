import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { screen } from "../sessions/inventory.ts";
import { ancestors, conceal } from "../sessions/query.ts";
import { label, Name, Offset, strict, text } from "./policy.ts";
import { type Access, byline, day, load, page, result, save, stamp } from "./store.ts";

const cap = 1000;
const full = `posted; oldest dropped at ${cap}`;
const draft = { topic: Name, text: text(1000) };
const ID = Schema.String.check(Schema.isUUID(4));
const Post = Schema.Struct({ ...stamp, ...draft, id: ID });
type Post = typeof Post.Type;
const decode = Schema.decodeUnknownSync(Schema.Array(Post).check(Schema.isMaxLength(cap)));

export const Input = strict(
  Schema.Struct({
    topic: Schema.optionalKey(Name),
    search: Schema.optionalKey(text(160)),
    offset: Offset,
    post: Schema.optionalKey(Schema.Struct(draft)),
    remove: Schema.optionalKey(ID),
  }).check(
    Schema.makeFilter(
      (value) => !(value.post || value.remove) || Object.keys(value).length === 1 || "Pass post or remove alone.",
    ),
  ),
);

export const Output = Schema.Struct({
  ...result,
  status: Schema.Literals(["topics", "posts", "posted", full, "removed", "not found"]),
  rows: Schema.Array(
    Schema.Struct({
      ...byline,
      topic: Name,
      id: Schema.optionalKey(ID),
      text: Schema.optionalKey(Schema.String),
    }),
  ),
});

function view({ file, author }: Access, stored: readonly Post[]) {
  const ids = new Set(stored.map((row) => row.author));
  const links = opened(file, (db) => {
    if (!screen(db, [author]).roots.has(author)) throw new Error("Channel unavailable to this session.");
    return ancestors(db, [...ids]);
  });
  const hidden = conceal(links);
  const names = new Map(links.filter(({ id }) => !hidden.has(id)).map(({ id, title }) => [id, label(title)]));
  const now = Date.now();
  const posts = stored.filter((row) => names.has(row.author) && row.at > now - 14 * day);
  const by = ({ author: id, topic, at }: Post) => ({
    author: id,
    topic,
    at: new Date(at).toISOString(),
    title: names.get(id)!,
  });
  const show = (row: Post) => ({ ...by(row), id: row.id, text: row.text });
  return { posts, now, by, show };
}

export async function run(here: Access, input: typeof Input.Type): Promise<typeof Output.Type> {
  const { author, space } = here;
  const { post, remove, topic, search, offset } = input;
  const current = view(here, await load(here, decode));
  const { posts } = current;
  if (remove) {
    const kept = posts.filter((row) => row.author !== author || row.id !== remove);
    if (kept.length === posts.length) return page(space, "not found", []);
    await save(here, kept);
    return page(space, "removed", []);
  }
  if (post) {
    const added = { ...post, author, at: current.now, id: crypto.randomUUID() };
    const dropped = posts.length === cap;
    if (dropped) posts.pop();
    posts.unshift(added);
    await save(here, posts);
    const { show } = view(here, posts);
    return page(space, dropped ? full : "posted", [show(added)]);
  }
  if (!topic && !search) {
    const groups = Map.groupBy(posts, (row) => row.topic);
    return page(
      space,
      "topics",
      [...groups.values()].map(([latest]) => current.by(latest)),
      offset,
    );
  }
  const query = search?.toLowerCase();
  const matches = posts.filter(
    (row) => (!topic || row.topic === topic) && (!query || row.text.toLowerCase().includes(query)),
  );
  return page(space, "posts", matches.map(current.show), offset);
}
