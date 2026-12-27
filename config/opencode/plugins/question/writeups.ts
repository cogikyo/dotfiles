import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Option, Schema } from "effect";
import { Parser } from "htmlparser2";
import { opened } from "../mail/store.ts";
import { humanInput } from "../sessions/hold.ts";
import { screen } from "../sessions/inventory.ts";
import { content } from "../sessions/query.ts";
import { data, entries, exists, library, pageKey, removed, type Card, type Entry, type Fail } from "./kept.ts";
import type { Question } from "./ledger.ts";
import { held } from "./reading.ts";
import { caps, Read } from "./rpc.ts";
import type { Call } from "./service.ts";
import { atomic, extensions, images, serial, type Ledger } from "./store.ts";

export { library };
const iso = (at: number) => new Date(at).toISOString();
const pageCap = 2 << 20;
const wordsCap = 256 << 10;
const lineCap = 1 << 20;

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

async function sources({ page, words }: Read, asker: string, pageID?: string) {
  const bytes = await source(page, pageCap);
  if (!html.test(bytes.toString("latin1", 0, 512))) throw new Error("questions: `page` isn't HTML");
  const text = (await source(words, wordsCap)).toString();
  const cwd = path.join(data, "previews");
  const copies = new Bun.Glob(
    pageID ? `{backup,local}/*/????-??-??/${asker}/*.${pageID}.html` : `*/*/*/${asker}/*.html`,
  );
  if (await exists(cwd)) {
    for await (const copy of copies.scan({ cwd, absolute: true })) {
      if (pageID && (await realpath(copy)) !== copy) continue;
      if ((await stat(copy)).size !== bytes.length) continue;
      if (bytes.equals(pageID ? await source(copy, pageCap) : await readFile(copy)))
        return { page: bytes, words: text };
    }
  }
  if (pageID)
    throw new Error(
      "questions: no identical preview copy with this page ID in this session; run `cogictl preview` again and use its new link",
    );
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

async function remove(root: string, { dir, card }: Entry) {
  const record = removed(root, card.key);
  await mkdir(path.dirname(record), { recursive: true, mode: 0o700 });
  if (!(await exists(record))) await atomic(record, JSON.stringify({ key: card.key, at: iso(Date.now()) }) + "\n");
  const child = Bun.spawn(["trash", "--", dir], { stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(`trash: ${await new Response(child.stderr).text()}`);
}

async function write(dir: string, card: Card, question?: Question) {
  const files = await images(card.question.id, question?.settled?.images ?? []);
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
  session: Card["session"];
  read: Read;
} & (
  | { question: Question; chat?: readonly Chat[]; offer?: never }
  | { offer: Call & { file: string }; question?: never; chat?: never }
);

function describe(input: Save, key: string, page: Buffer): Card {
  const { session, read, offer, question, chat = [] } = input;
  const heading = title(page.toString());
  if (offer) {
    const at = iso(Date.now());
    const header = heading || path.parse(read.page).name;
    return {
      key,
      at,
      title: header,
      session,
      question: { id: offer.messageID, header, text: "", options: [], asked_at: at },
    };
  }
  const { id, at, header, text, options } = question;
  return {
    key,
    at: iso(at),
    title: heading || header,
    session,
    question: { id, header, text, options: options.map(({ label }) => label), asked_at: iso(at) },
    ...reply(question, chat),
  };
}

async function retry(
  { dir, card }: Entry,
  parent: string,
  { session, offer, read }: Extract<Save, { offer: Call }>,
  { page, words }: { page: Buffer; words: string },
) {
  if (
    card.session.id !== session.id ||
    card.session.root !== session.root ||
    path.dirname(dir) !== parent ||
    !page.equals(await readFile(path.join(dir, "page.html"))) ||
    !Buffer.from(words).equals(await readFile(path.join(dir, "words.md")))
  )
    throw new Error(
      "questions: this page was saved with a different session, work folder or content; send it again for a new link",
    );
  const id = await readFile(path.join(dir, "call-id"), "utf8").catch((error: unknown) => {
    throw new Error("questions: cannot identify the original offer; send the page again for a new link", {
      cause: error,
    });
  });
  const original = recorded(offer.file, session.id, card.question.id, id);
  if (original?.keep.link !== read.link)
    throw new Error("questions: the original offer is no longer in this chat; send the page again for a new link");
}

function destination(root: string, { session, read }: Save) {
  const work =
    read.work || ["LeadPier", "trend"].includes(path.relative(homedir(), session.directory).split(path.sep)[0]);
  return work ? path.join(root, "work") : root;
}

export async function save(root: string, input: Save, fail?: Fail) {
  const { session, read, question, offer } = input;
  const pageID = read.link.slice(-64);
  const { page, words } = await sources(read, session.id, offer && pageID);
  const card = describe(input, pageID, page);
  check(card, words, page.length);
  if (await exists(removed(root, card.key))) throw new Error("questions: this write-up was removed");
  const parent = destination(root, input);
  for await (const entry of entries(root, fail, offer && pageID)) {
    if (entry.card.key !== card.key) continue;
    if (offer && entry.card.question.id.startsWith("msg_")) {
      await retry(entry, parent, input, { page, words });
      return entry;
    }
    if (!question || entry.card.question.id !== question.id)
      throw new Error("questions: this page is already on another card; send it again for a new link");
    return { dir: entry.dir, card: await update(entry, question, input.chat ?? []) };
  }
  const slug =
    Array.from(card.question.header)
      .slice(0, caps.header)
      .join("")
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-|-$/gu, "") || "write-up";
  const date = new Date(card.at).toLocaleDateString("sv-SE");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const names = new Set(await readdir(parent));
  const base = `${date}-${slug}`;
  let folder = base;
  for (let n = 2; names.has(folder); n++) folder = `${base}-${n}`;
  const dir = path.join(parent, folder);
  const temp = await mkdtemp(path.join(parent, ".pending-"));
  try {
    await atomic(path.join(temp, "page.html"), page);
    await atomic(path.join(temp, "words.md"), words);
    if (offer) await atomic(path.join(temp, "call-id"), offer.id);
    await write(temp, card, question);
    await rename(temp, dir);
    return { dir, card };
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

const requested = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ keep: Read })), {
  onExcessProperty: "error",
});

function owner(file: string, { sessionID, messageID, id, agent, automation }: Call, read: Read) {
  if (
    agent !== "collab" ||
    automation ||
    !/^ses_[A-Za-z0-9_-]{1,60}$/u.test(sessionID) ||
    !/^msg_[A-Za-z0-9_-]{1,60}$/u.test(messageID) ||
    !id
  )
    throw new Error("questions: only top-level Collab can offer a write-up with `keep`");
  const row = recorded(file, sessionID, messageID, id);
  if (!row || !isDeepStrictEqual(row.keep, read))
    throw new Error("questions: no matching visible `questions` call; send the page again for a new link");
  return { id: sessionID, root: sessionID, directory: row.directory, title: row.title };
}

function recorded(file: string, sessionID: string, messageID: string, id: string) {
  return opened(file, (db) => {
    if (!screen(db, [sessionID]).roots.has(sessionID))
      throw new Error("questions: `keep` needs a visible, open top-level session outside REFUSALS");
    const row = db
      .query<{ directory: string; title: string; input: string }, [string, string, string]>(
        `SELECT s.directory, coalesce(s.title,s.id) AS title, p.value -> '$.state.input' AS input
         FROM session_v2 s JOIN session_message m ON m.session_id=s.id, json_each(${content("m")}) p
         WHERE s.id=? AND m.id=? AND m.type='assistant' AND m.data ->> '$.agent'='collab'
           AND (s.revert IS NULL OR m.seq < (SELECT seq FROM session_message WHERE session_id=s.id AND id=s.revert ->> '$.messageID'))
           AND p.value ->> '$.id'=? AND p.value ->> '$.type'='tool' AND p.value ->> '$.name'='questions'
           AND p.value ->> '$.state.status' IN ('running','completed','error')`,
      )
      .get(sessionID, messageID, id);
    const input = row && Option.getOrUndefined(requested(row.input));
    if (row && input) return { directory: row.directory, title: row.title, keep: input.keep };
  });
}

export function archive(file: string, book: Ledger, fail: Fail) {
  const keep = (read: Read, offer: Call) =>
    serial("write-ups", async () => {
      const pending = (await book.all()).find((q) => q.asker === offer.sessionID && q.read && q.state === "open");
      if (pending) throw new Error(held(pending));
      const session = owner(file, offer, read);
      await save(library, { offer: { ...offer, file }, session, read }, fail);
    });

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
    if (card.question.id.startsWith("msg_") || card.answer?.via === "card") return;
    const q = only ?? (await book.load(card.question.id));
    if (q?.read?.slice(-64) !== card.key) return;
    if (card.answer && q.state === "closed" && (q.reopened ?? q.at) < Date.parse(card.answer.at)) return;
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
  return { ask, keep, sync, problem };
}

if (import.meta.main) {
  const [operation, id] = Bun.argv.slice(2);
  if (operation !== "remove" || !pageKey.test(id)) throw new Error("usage: bun writeups.ts remove PAGE_ID");
  const saved = await Array.fromAsync(entries(library));
  const entry = saved.find(({ card }) => card.key === id);
  if (!entry) throw new Error("write-up not found");
  await remove(library, entry);
}
