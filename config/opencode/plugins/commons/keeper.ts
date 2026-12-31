import { above, chain } from "../focus/links.ts";
import { nextSweep } from "../mail/backstop.ts";
import type { Receipts } from "../mail/receipts.ts";
import { current as mailbox, reader } from "../mail/store.ts";
import { active, type Fail, inspect, warn } from "./events.ts";
import { classify, label, type Space } from "./policy.ts";
import { current } from "./store.ts";
import { letters } from "./timeline.ts";
import { blocked, live, parks, people, type Person, project, type Topic } from "./topics.ts";

const opened = reader("commons-keeper");

type Where = { file: string; space: Space; signal: AbortSignal };
type Due = { space: Space; topic: string; seq: number };

function report(here: Where, topic: Topic, visible: Map<string, Person>, blocks: Awaited<ReturnType<typeof parks>>) {
  const { name, note } = topic;
  const { file, space } = here;
  const waiting = blocked(visible, topic, blocks);
  const posts = topic.posts
    .filter(({ seq }) => seq > (note?.seq ?? 0))
    .map(({ session, at, data }) => ({
      session,
      at,
      title: visible.get(session)!.title,
      text: data.text,
      state: data.state,
    }));
  const mail = letters(file, space, name, note?.at);
  const peers = opened(file, (db) =>
    people(
      db,
      [],
      mail.flatMap(({ from, to }) => [from, to]),
    ),
  );
  return {
    name,
    space,
    until: note?.data.until,
    headline: note?.data.headline,
    posts,
    waiting,
    letters: mail.filter(({ from, to }) => from !== to && peers.has(from) && peers.has(to)),
  };
}

async function participation(file: string, sessionID: string, signal: AbortSignal) {
  const session = opened(file, (db) => people(db, [], [sessionID]).get(sessionID));
  if (!session || session.closed) return;
  const space = await classify(session.directory, signal).catch(() => undefined);
  signal.throwIfAborted();
  if (!space) return;
  const { topics, visible, now } = current({ file, space, author: sessionID });
  const keeping: Topic[] = [];
  const following: Topic[] = [];
  for (const topic of [...topics.values()].toSorted((a, b) => b.at - a.at)) {
    if (!live(topic, now)) continue;
    if (topic.keeper.id === sessionID) keeping.push(topic);
    else if (topic.members.has(sessionID)) following.push(topic);
  }
  return { here: { file, space, signal }, visible, keeping, following };
}

const summary = ({ name, keeper, tagline, note }: Topic) => ({
  name,
  keeper: keeper.title ?? keeper.id,
  headline: note?.data.headline,
  tagline,
  until: note?.data.until,
});

export async function sessionTopics(file: string, sessionID: string, signal = AbortSignal.timeout(5000)) {
  const topics = await participation(file, sessionID, signal);
  return { keeping: topics?.keeping.map(summary) ?? [], following: topics?.following.map(summary) ?? [] };
}

export async function kept(file: string, sessionID: string, signal = AbortSignal.timeout(5000)) {
  const topics = await participation(file, sessionID, signal);
  if (!topics?.keeping.length) return [];
  const { here, visible, keeping } = topics;
  const blocks = await parks(here, visible);
  signal.throwIfAborted();
  return keeping.map((topic) => report(here, topic, visible, blocks));
}

function body(item: ReturnType<typeof report>, takeover: boolean) {
  const { name, until, posts, letters: mail, waiting } = item;
  const action = takeover
    ? `The keeper closed. Take over with board({ keep: { name: "${name}", to: yourSessionID } }), then renew or close it.`
    : "Renew or close it.";
  const lines = [
    `Review ${name} now, before the note ends at ${new Date(until!).toISOString()}. ${action}`,
    `Since the note: ${posts.length} post${posts.length === 1 ? "" : "s"}, ${mail.length} letter${mail.length === 1 ? "" : "s"}. Still blocked: ${waiting.length}.`,
    `Read tools.opencode.board({ name: "${name}" }) or board({ history: "${name}" }).`,
    ...waiting.map(
      (row) =>
        `Waiting: ${row.title ?? row.id}${row.on ? ` on ${row.on}` : ""}${row.condition ? `: ${row.condition}` : ""}`,
    ),
    ...posts.map(
      (row) => `${row.state ?? "Post"} from ${row.title ?? row.session}: ${label(row.text) ?? "(see channel)"}`,
    ),
    ...mail.map((row) => `Letter ${row.id} from ${row.from} to ${row.to}: ${row.subject}`),
  ];
  const text = lines.join("\n");
  return text.length <= 4000 ? text : `${text.slice(0, 3980)}… (more in history)`;
}

const hour = 3_600_000;
const due = `
  SELECT space,topic,seq FROM event WHERE kind='note' AND json_valid(data)
    AND data ->> '$.until'>?1 AND data ->> '$.until'<=?2
    AND data ->> '$.until' - max(?3, (data ->> '$.until'-at)/10) <= ?1`;

function recipient(file: string, keeper: Person) {
  if (!keeper.closed) return keeper;
  const links = above(file, [keeper.id]);
  const ids = chain(keeper.id, links).filter((id) => !links.get(id)?.hidden);
  const visible = opened(file, (db) => people(db, [], ids));
  for (const id of ids) {
    const candidate = visible.get(id);
    if (candidate?.role?.role === "owner" || candidate?.role?.role === "coordinator") return candidate;
  }
}

async function remind(box: Receipts, { space, seq, topic: name }: Due, signal: AbortSignal) {
  if (box.reminded(seq)) return;
  const file = box.host;
  const events = inspect(file, (db) => active(db, space, name));
  const visible = opened(file, (db) => people(db, events));
  const topic = project(events, visible);
  if (topic?.note?.seq !== seq) return;
  const target = recipient(file, topic.keeper);
  if (!target || (await classify(target.directory, signal)) !== space) return;
  const here = { file, signal, space };
  const item = report(here, topic, visible, await parks(here, visible));
  if (signal.aborted || !live(topic, Date.now())) return;
  if (inspect(file, (db) => active(db, space, name).at(-1)?.seq) !== events.at(-1)!.seq) return;
  const saved = box.recheck(
    seq,
    target.id,
    { directory: target.directory, space },
    { topic: name, body: body(item, topic.keeper.closed) },
  );
  if (saved) box.received?.(target.id);
}

export async function recheck(box: Receipts, signal: AbortSignal, fail: Fail) {
  const now = Date.now();
  const rows = inspect(box.host, (db) =>
    db.query<Due, [number, number, number]>(due).all(now, now + 12 * hour, hour / 4),
  );
  await Promise.all(
    rows.map((row) => remind(box, row, signal).catch((error: unknown) => warn("keeper reminder", error, fail))),
  );
}

export async function reminders(box: Receipts, signal: AbortSignal, fail: Fail) {
  const key = `commons:${crypto.randomUUID()}`;
  while (await nextSweep(key, signal)) {
    try {
      if (mailbox(box.host) === box) await recheck(box, signal, fail);
    } catch (error) {
      if (!signal.aborted) warn("keeper reminders", error, fail);
    }
  }
}
