import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { Parser } from "htmlparser2";
import { opened } from "../mail/store.ts";
import { humanInput } from "../sessions/hold.ts";
import { screen } from "../sessions/inventory.ts";
import type { Question } from "./ledger.ts";
import type { Read } from "./rpc.ts";
import { atomic, extensions, images, serial, type Ledger } from "./store.ts";

const data = path.join(homedir(), ".local/share/cogikyo");
export const library = path.join(data, "lab/write-ups");
const key = /^[a-f0-9]{64}$/u;
const iso = (at: number) => new Date(at).toISOString();
const pageCap = 2 << 20;
const wordsCap = 256 << 10;
const lineCap = 1 << 20;

const Session = Schema.Struct({
  id: Schema.String,
  root: Schema.String,
  title: Schema.String,
  directory: Schema.String,
});
const Card = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(key)),
  at: Schema.String,
  title: Schema.String,
  session: Session,
  question: Schema.Struct({
    id: Schema.String,
    header: Schema.String,
    text: Schema.String,
    options: Schema.Array(Schema.String),
    asked_at: Schema.String,
  }),
  answer: Schema.optionalKey(
    Schema.Struct({
      by: Schema.Literal("user"),
      via: Schema.Literals(["card", "chat"]),
      at: Schema.String,
      choices: Schema.Array(Schema.String),
      text: Schema.String,
      images: Schema.Int,
    }),
  ),
  message_ids: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Card = typeof Card.Type;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Card));
type Entry = { dir: string; card: Card };
type Chat = { id: string; at: number; text: string };

const typed = `SELECT id, time_created AS at, data ->> '$.text' AS text FROM session_message
  WHERE session_id = ?1 AND time_created > ?2 AND time_created <= ?3 AND ${humanInput("data", "lab")} ORDER BY seq`;

export const spoke = (file: string, { asker, at, reopened = at, settled }: Question) =>
  opened(file, (db) => db.query<Chat, [string, number, number]>(typed).all(asker, reopened, settled?.at ?? Date.now()));

function reply({ state, settled }: Question, chat: readonly Chat[]) {
  if (!settled) return {};
  if (state === "answered" && settled.by === "user")
    return {
      answer: {
        by: "user",
        via: "card",
        at: iso(settled.at),
        choices: settled.choices ?? [],
        text: settled.text ?? "",
        images: settled.images?.length ?? 0,
      },
    } as const;
  if (!chat.length) return {};
  return {
    answer: {
      by: "user",
      via: "chat",
      at: iso(chat.at(-1)!.at),
      choices: [],
      text: chat.map(({ text }) => text).join("\n\n"),
      images: 0,
    },
    message_ids: chat.map(({ id }) => id),
  } as const;
}

function title(html: string) {
  let inside = false;
  let text = "";
  const parser = new Parser({
    onopentag(tag) {
      if (tag === "body" || tag === "svg") parser.pause();
      if (tag === "title") inside = true;
    },
    ontext(value) {
      if (inside) text += value;
    },
    onclosetag(tag) {
      if (tag === "title") parser.pause();
    },
  });
  parser.end(html);
  return Array.from(text.trim().replaceAll(/\s+/gu, " ")).slice(0, 200).join("");
}

async function source(name: string, cap: number) {
  if (!path.isAbsolute(name)) throw new Error("questions: `page` and `words` must be absolute paths");
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > cap)
      throw new Error(`questions: expected a file of 1–${cap} bytes: ${name}`);
    const bytes = await file.readFile();
    if (bytes.length !== info.size || !isUtf8(bytes) || bytes.includes(0))
      throw new Error(`questions: expected UTF-8 without NUL: ${name}`);
    return bytes;
  } finally {
    await file.close();
  }
}

const html =
  /^[\t\n\f\r ]*<(?:!doctype html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p|!--)[ >]/i;

async function sources({ page, words }: Read, asker: string) {
  const bytes = await source(page, pageCap);
  if (!html.test(bytes.toString("latin1", 0, 512))) throw new Error("questions: `page` isn't HTML");
  const text = (await source(words, wordsCap)).toString();
  const copies = new Bun.Glob(`*/*/*/${asker}/*.html`);
  for await (const copy of copies.scan({ cwd: path.join(data, "previews"), absolute: true })) {
    if ((await stat(copy)).size === bytes.length && bytes.equals(await readFile(copy)))
      return { page: bytes, words: text };
  }
  throw new Error("questions: `page` doesn't match a copy sent by `cogictl preview` from this session");
}

class Invalid extends Error {}

function check({ message_ids: _, ...card }: Card, words: string, page_size: number) {
  const line = JSON.stringify({ op: "put", kind: "write-up", ...card, words, page_size }, (_field, value: unknown) => {
    if (typeof value === "string" && (value.includes("\0") || !value.isWellFormed()))
      throw new Invalid("a write-up must be UTF-8 without NUL");
    return value;
  });
  if (Buffer.byteLength(line) > lineCap) throw new Invalid("a write-up must fit Lab's 1 MiB JSON line");
}

const removed = (root: string, id: string) => path.join(root, ".removed", `${id}.json`);
const exists = (name: string) =>
  stat(name).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

async function* cards(root: string) {
  if (!(await exists(root))) return;
  for (const prefix of ["", "work/"])
    yield* new Bun.Glob(`${prefix}????-??-??-*/card.json`).scan({ cwd: root, absolute: true });
}

type Fail = (what: string, error: unknown) => void;

async function* entries(root: string, fail: Fail = console.error) {
  for await (const file of cards(root)) {
    try {
      yield { dir: path.dirname(file), card: decode(await readFile(file, "utf8")) };
    } catch (error) {
      fail("read write-up", error);
    }
  }
}

async function remove(root: string, { dir, card }: Entry) {
  const record = removed(root, card.key);
  await mkdir(path.dirname(record), { recursive: true, mode: 0o700 });
  if (!(await exists(record))) await atomic(record, JSON.stringify({ key: card.key, at: iso(Date.now()) }) + "\n");
  const child = Bun.spawn(["trash", "--", dir], { stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(`trash: ${await new Response(child.stderr).text()}`);
}

async function write(dir: string, card: Card, question: Question) {
  const files = await images(question.id, question.settled?.images ?? []);
  await Promise.all(
    files.map((image, index) => atomic(path.join(dir, `answer-${index + 1}.${extensions[image.mime]}`), image.bytes)),
  );
  await atomic(path.join(dir, "card.json"), JSON.stringify(card, null, 2) + "\n");
}

async function change({ dir, card }: Entry, question: Question, chat: readonly Chat[]) {
  const { answer, message_ids: _, ...rest } = card;
  const next = { ...rest, ...reply(question, chat) };
  if (!next.answer || JSON.stringify(next.answer) === JSON.stringify(answer)) return;
  check(next, await readFile(path.join(dir, "words.md"), "utf8"), (await stat(path.join(dir, "page.html"))).size);
  return next;
}

async function update(entry: Entry, question: Question, chat: readonly Chat[]) {
  const next = await change(entry, question, chat);
  if (next) await write(entry.dir, next, question);
  return next ?? entry.card;
}

type Save = {
  question: Question;
  session: typeof Session.Type;
  read: Read;
  chat?: readonly Chat[];
};

export async function save(root: string, { question, session, read, chat = [] }: Save, fail?: Fail) {
  const { page, words } = await sources(read, session.id);
  const { id, at, header, text, options } = question;
  const card: Card = {
    key: read.link.slice(-64),
    at: iso(at),
    title: title(page.toString()) || header,
    session,
    question: { id, header, text, options: options.map(({ label }) => label), asked_at: iso(at) },
    ...reply(question, chat),
  };
  check(card, words, page.length);
  if (await exists(removed(root, card.key))) throw new Error("questions: this write-up was removed");
  for await (const entry of entries(root, fail)) {
    if (entry.card.key !== card.key) continue;
    if (entry.card.question.id !== id)
      throw new Error("questions: this page is already on another card; send it again for a new link");
    return { dir: entry.dir, card: await update(entry, question, chat) };
  }
  const work =
    read.work || ["LeadPier", "trend"].includes(path.relative(homedir(), session.directory).split(path.sep)[0]);
  const parent = work ? path.join(root, "work") : root;
  const slug =
    header
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-|-$/gu, "") || "write-up";
  const date = new Date(at).toLocaleDateString("sv-SE");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const names = new Set(await readdir(parent));
  const base = `${date}-${slug}`;
  let name = base;
  for (let n = 2; names.has(name); n++) name = `${base}-${n}`;
  const dir = path.join(parent, name);
  const temp = await mkdtemp(path.join(parent, ".pending-"));
  try {
    await atomic(path.join(temp, "page.html"), page);
    await atomic(path.join(temp, "words.md"), words);
    await write(temp, card, question);
    await rename(temp, dir);
    return { dir, card };
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

export function archive(file: string, book: Ledger, fail: Fail) {
  const ask = (question: Question, read: Read) =>
    serial("write-ups", async () => {
      const { asker, root } = question;
      const session = opened(file, (db) => {
        if (screen(db, [asker, root]).hidden.size) return;
        const row = db
          .query<{ directory: string; title: string }, [string]>(
            "SELECT directory, coalesce(title,id) AS title FROM session_v2 WHERE id=?",
          )
          .get(asker);
        if (!row) throw new Error("questions: no session for this write-up");
        return { id: asker, root, ...row };
      });
      if (!session) {
        await sources(read, asker);
        return book.save(question);
      }
      const entry = await save(library, { question, session, read }, fail);
      try {
        await book.save(question);
      } catch (error) {
        await remove(library, entry);
        throw error;
      }
    });

  const chat = (q: Question) => (q.state === "closed" && q.settled?.by === q.asker ? spoke(file, q) : []);

  const problem = async (q: Question) => {
    try {
      for await (const entry of entries(library, fail)) {
        if (entry.card.question.id !== q.id) continue;
        await change(entry, q, chat(q));
        break;
      }
    } catch (error) {
      if (error instanceof Invalid) return error.message;
      fail("check write-up", error);
    }
  };

  const reconcile = async (entry: Entry, hidden: ReadonlySet<string>, only?: Question) => {
    const { card } = entry;
    if (hidden.has(card.session.id) || hidden.has(card.session.root) || (await exists(removed(library, card.key)))) {
      await remove(library, entry);
      return;
    }
    if (card.answer?.via === "card") return;
    const q = only ?? (await book.load(card.question.id));
    if (!q || q.read?.slice(-64) !== card.key) return;
    if (card.answer?.via === "chat" && q.state === "closed" && (q.reopened ?? q.at) < Date.parse(card.answer.at))
      return;
    await update(entry, q, chat(q));
  };

  const sync = (only?: Question) =>
    serial("write-ups", async () => {
      const saved = await Array.fromAsync(entries(library, fail));
      const selected = only ? saved.filter(({ card }) => card.question.id === only.id) : saved;
      if (!selected.length) return;
      const ids = selected.flatMap(({ card }) => [card.session.id, card.session.root]);
      const hidden = opened(file, (db) => screen(db, ids).hidden);
      await Array.fromAsync(selected, (entry) =>
        reconcile(entry, hidden, only).catch((error: unknown) => fail("update write-up", error)),
      );
    });
  return { ask, sync, problem };
}

if (import.meta.main) {
  const [operation, id] = Bun.argv.slice(2);
  if (operation !== "remove" || !key.test(id)) throw new Error("usage: bun writeups.ts remove PAGE_ID");
  const saved = await Array.fromAsync(entries(library));
  const entry = saved.find(({ card }) => card.key === id);
  if (!entry) throw new Error("write-up not found");
  await remove(library, entry);
}
