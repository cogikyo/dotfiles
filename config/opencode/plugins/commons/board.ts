import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { screen } from "../sessions/inventory.ts";
import { label, Name, Offset, overlaps, Push, Repo, resolve, Scope, strict, text } from "./policy.ts";
import { type Access, byline, day, load, page, result, save, stamp } from "./store.ts";

const cap = 256;
const fields = { name: Name, text: text(1000), source: text(300), sooner: Schema.optionalKey(text(200)) };
const Draft = Schema.Struct({
  ...fields,
  until: Schema.Union([Schema.Int, Schema.String.check(Schema.isMaxLength(64))]),
  repos: Schema.optionalKey(Schema.Array(Repo).check(Schema.isBetweenLength(1, 6))),
});
const Entry = Schema.Struct({ ...stamp, ...fields, until: Schema.Int, repos: Schema.Array(Scope) });
type Entry = typeof Entry.Type;
const decode = Schema.decodeUnknownSync(Schema.Array(Entry).check(Schema.isMaxLength(cap)));

export const Input = strict(
  Schema.Struct({
    name: Schema.optionalKey(Name),
    push: Schema.optionalKey(Push),
    offset: Offset,
    post: Schema.optionalKey(Draft),
    clear: Schema.optionalKey(Name),
  }).check(
    Schema.makeFilter(
      (value) => !(value.post || value.clear) || Object.keys(value).length === 1 || "Pass post or clear alone.",
    ),
    Schema.makeFilter(({ name, push }) => !name || !push || "Read by name or by push."),
  ),
);

const none = "none posted, which doesn’t mean clear";
export const Output = Schema.Struct({
  ...result,
  status: Schema.Literals([
    "posted",
    "posted with overlap",
    "cleared",
    "not found",
    "current advisories",
    none,
    "couldn't check",
  ]),
  rows: Schema.Array(
    Schema.Struct({
      ...byline,
      ...fields,
      until: Schema.String,
      repos: Schema.Array(Repo),
      state: Schema.Literals(["current", "expired"]),
    }),
  ),
});

function expiry(until: (typeof Draft.Type)["until"], now: number) {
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

function intersects(a: Entry, b: Entry) {
  if (!a.repos.length && !b.repos.length) return a.name === b.name;
  return a.repos.some((one) => b.repos.some((two) => overlaps(one, two)));
}

function view({ file, author }: Access, stored: readonly Entry[]) {
  const ids = new Set(stored.map((row) => row.author));
  ids.add(author);
  const { roots } = opened(file, (db) => screen(db, ids));
  if (!roots.has(author)) throw new Error("Board unavailable to this session.");
  const now = Date.now();
  const rows = stored.filter((row) => roots.has(row.author) && row.until > now - day);
  const show = ({ at, until, repos, ...row }: Entry): (typeof Output.Type)["rows"][number] => ({
    ...row,
    title: label(roots.get(row.author)!.title),
    at: new Date(at).toISOString(),
    until: new Date(until).toISOString(),
    state: until > now ? "current" : "expired",
    repos: repos.map(({ key, ...repo }) => repo),
  });
  return { rows, now, show };
}

async function reports(here: Access, input: typeof Input.Type): Promise<typeof Output.Type> {
  const { author, space, signal } = here;
  const { name, post, clear, offset } = input;
  const push = input.push && (await resolve(input.push, space, signal));
  const repos = await Promise.all((post?.repos ?? []).map((repo) => resolve(repo, space, signal)));
  const current = view(here, await load(here, decode));
  if (post || clear) {
    const kept = current.rows.filter((row) => row.author !== author || row.name !== (post?.name ?? clear));
    if (!post) {
      if (kept.length === current.rows.length) return page(space, "not found", []);
      await save(here, kept);
      return page(space, "cleared", []);
    }
    if (kept.length === cap) {
      const oldest = kept.reduce((a, b) => (a.until < b.until ? a : b));
      if (oldest.until > current.now)
        throw new Error(`Board full (${cap} entries). Clear or replace one of your entries.`);
      kept.splice(kept.indexOf(oldest), 1);
    }
    const added = { ...post, author, at: current.now, until: expiry(post.until, current.now), repos };
    kept.unshift(added);
    await save(here, kept);
    const { rows, now, show } = view(here, kept);
    const others = rows.filter((row) => row.author !== author && row.until > now && intersects(added, row));
    const { next, ...receipt } = page(
      space,
      others.length ? "posted with overlap" : "posted",
      [added, ...others].map(show),
    );
    return receipt;
  }
  const matches = current.rows.filter(
    (row) => (!name || row.name === name) && (!push || row.repos.some((repo) => overlaps(push, repo))),
  );
  const live = matches.filter((row) => row.until > current.now);
  const expired = matches.filter((row) => row.until <= current.now);
  return page(space, live.length ? "current advisories" : none, [...live, ...expired].map(current.show), offset);
}

export async function run(here: Access, input: typeof Input.Type): Promise<typeof Output.Type> {
  if (!input.push) return reports(here, input);
  try {
    return await reports(here, input);
  } catch {
    return page(here.space, "couldn't check", []);
  }
}
