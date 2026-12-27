import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Option, Schema } from "effect";

export const data = path.join(homedir(), ".local/share/cogikyo");
export const library = path.join(data, "lab/write-ups");
export const pageKey = /^[a-f0-9]{64}$/u;

const Card = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(pageKey)),
  at: Schema.String,
  title: Schema.String,
  session: Schema.Struct({
    id: Schema.String,
    root: Schema.String,
    title: Schema.String,
    directory: Schema.String,
  }),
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
export type Card = typeof Card.Type;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Card));
const identity = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ key: Card.fields.key })));
export type Entry = { dir: string; card: Card };
export type Fail = (what: string, error: unknown) => void;

export const removed = (root: string, id: string) => path.join(root, ".removed", `${id}.json`);
export const exists = (name: string) =>
  stat(name).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

async function* files(root: string, name: "card.json" | "call-id") {
  if (!(await exists(root))) return;
  for (const prefix of ["", "work/"])
    yield* new Bun.Glob(`${prefix}????-??-??-*/${name}`).scan({ cwd: root, absolute: true });
}

export async function* entries(root: string, fail: Fail = console.error, saving?: string) {
  for await (const file of files(root, "card.json")) {
    let raw;
    try {
      raw = await readFile(file, "utf8");
      yield { dir: path.dirname(file), card: decode(raw) };
    } catch (error) {
      if (saving) {
        const known = Option.getOrUndefined(identity(raw));
        if (known ? known.key === saving : raw === undefined || raw.includes(saving))
          throw new Error("questions: could not verify ownership of this page; no copy was written", { cause: error });
      }
      fail("read write-up", error);
    }
  }
}

export async function offers(sessionID: string) {
  const found = new Map<string, { message: string; call: string; title: string }>();
  for await (const file of files(library, "call-id")) {
    try {
      const card = decode(await readFile(path.join(path.dirname(file), "card.json"), "utf8"));
      if (card.session.id !== sessionID || card.session.root !== sessionID || !card.question.id.startsWith("msg_"))
        continue;
      if (await exists(removed(library, card.key))) continue;
      const call = await readFile(file, "utf8");
      found.set(card.key, { message: card.question.id, call, title: card.title });
    } catch (error) {
      console.error("read plan page", error);
    }
  }
  return found;
}
