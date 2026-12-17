import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { opened } from "../mail/store.ts";
import { Question, type Image } from "./ledger.ts";
import { caps } from "./rpc.ts";

export type Storage = {
  readonly get: (key: string) => Promise<unknown>;
  readonly set: (key: string, value: Schema.Json) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
  readonly scan: (options: { readonly prefix: string; readonly after?: string; readonly limit?: number }) => Promise<{
    readonly entries: readonly { readonly key: string; readonly value: unknown }[];
    readonly next?: string;
  }>;
};

const QUEUES = Symbol.for("opencode.question.queues");

function queues() {
  const host = globalThis as typeof globalThis & { [QUEUES]?: Map<string, Promise<unknown>> };
  return (host[QUEUES] ??= new Map());
}

export function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const shared = queues();
  const run = (shared.get(key) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => undefined);
  shared.set(key, tail);
  void tail.then(() => {
    if (shared.get(key) === tail) shared.delete(key);
    return undefined;
  });
  return run;
}

const CLAIMS = Symbol.for("opencode.question.claims");

export function claim(key: string) {
  const host = globalThis as typeof globalThis & { [CLAIMS]?: Map<string, number> };
  const seen = (host[CLAIMS] ??= new Map());
  const now = Date.now();
  for (const [known, at] of seen) if (now - at > 10 * 60_000) seen.delete(known);
  if (seen.has(key)) return false;
  seen.set(key, now);
  return true;
}

const prefix = "q/";

export function ledger(storage: Storage) {
  const load = async (id: string) => {
    const value = await storage.get(prefix + id);
    return value === undefined ? undefined : Schema.decodeUnknownSync(Question)(value);
  };
  const save = (question: Question) => storage.set(prefix + question.id, Schema.encodeSync(Question)(question));
  const remove = (id: string) => storage.remove(prefix + id);
  const all = async (after?: string): Promise<Question[]> => {
    const page = await storage.scan({ prefix, after, limit: 1000 });
    const found = page.entries.flatMap(({ value }) => (Schema.is(Question)(value) ? [value] : []));
    return page.next ? [...found, ...(await all(page.next))] : found;
  };
  return { load, save, remove, all };
}

export type Ledger = ReturnType<typeof ledger>;

const subtree = `
  WITH RECURSIVE tree(id, top) AS (
    SELECT value, value FROM json_each(?1)
    UNION ALL
    SELECT child.id, tree.top FROM tree JOIN session_v2 AS child ON child.parent_id = tree.id
  )
  SELECT tree.top AS top FROM tree JOIN session_v2 AS session ON session.id = tree.id
  GROUP BY tree.top
  HAVING NOT MAX(session.time_busy IS NOT NULL AND (session.time_idle IS NULL OR session.time_busy > session.time_idle))
    AND MAX(COALESCE(session.time_idle, 0)) <= ?2`;

export function quiet(file: string, askers: readonly string[], settle: number): ReadonlySet<string> {
  if (!askers.length) return new Set();
  return new Set(
    opened(file, (db) =>
      db
        .query<{ top: string }, [string, number]>(subtree)
        .all(JSON.stringify([...new Set(askers)]), Date.now() - settle)
        .map((row) => row.top),
    ),
  );
}

const folder = () =>
  path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "opencode", "questions");
const extensions: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const types = Object.fromEntries(
  [...Object.entries(extensions), ["image/jpeg", "jpeg"]].map(([mime, ext]) => [ext, mime]),
);
const uploads = "/tmp/opencode/";

export type Upload = Image & { readonly bytes: Uint8Array };

export class BadImage extends Error {}

async function bytes(uri: string): Promise<{ mime: string; bytes: Uint8Array }> {
  const data = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/u.exec(uri);
  if (data) return { mime: data[1], bytes: Buffer.from(data[2], "base64") };
  if (!uri.startsWith("file://")) throw new BadImage("an image URI must be data:image/… or file:///tmp/opencode/…");
  let parsed: URL;
  let pathname: string;
  try {
    parsed = new URL(uri);
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    throw new BadImage("malformed image file URI");
  }
  if (parsed.hostname) throw new BadImage(`image files must sit under ${uploads}`);
  const file = path.resolve(pathname);
  if (!file.startsWith(uploads)) throw new BadImage(`image files must sit under ${uploads}`);
  const mime = types[path.extname(file).slice(1).toLowerCase()];
  if (!mime) throw new BadImage("image files must be .png, .jpg or .webp");
  const root = await realpath(uploads).catch(() => uploads.slice(0, -1));
  const real = await realpath(file).catch(() => undefined);
  if (!real || !real.startsWith(`${root}${path.sep}`)) throw new BadImage(`image files must sit under ${uploads}`);
  const found = await readFile(real).catch(() => undefined);
  if (!found) throw new BadImage(`cannot read ${file}`);
  return { mime, bytes: found };
}

export async function uploaded(uris: readonly string[]): Promise<Upload[]> {
  return Promise.all(
    uris.map(async (uri) => {
      const found = await bytes(uri);
      if (!found.bytes.length || found.bytes.length > caps.image)
        throw new BadImage(`an image must be 1 byte to ${caps.image / 1024 / 1024} MiB`);
      const sha256 = createHash("sha256").update(found.bytes).digest("hex");
      return { mime: found.mime, size: found.bytes.length, sha256, bytes: found.bytes };
    }),
  );
}

const named = (id: string, index: number, mime: string) => path.join(folder(), id, `${index}.${extensions[mime]}`);

export async function keep(id: string, files: readonly Upload[]) {
  if (!files.length) return;
  await mkdir(path.join(folder(), id), { recursive: true, mode: 0o700 });
  await Promise.all(
    files.map(async (image, index) => {
      const target = named(id, index, image.mime);
      await writeFile(`${target}.tmp`, image.bytes, { mode: 0o600 });
      await rename(`${target}.tmp`, target);
    }),
  );
}

export const images = (id: string, refs: readonly Image[]) =>
  Promise.all(
    refs.map(async (ref, index) => ({ ...ref, bytes: new Uint8Array(await readFile(named(id, index, ref.mime))) })),
  );

export const drop = (id: string) => rm(path.join(folder(), id), { recursive: true, force: true });

export async function orphans(kept: ReadonlySet<string>) {
  const found = await readdir(folder()).catch(() => []);
  const old = async (id: string) => Date.now() - (await stat(path.join(folder(), id))).mtimeMs > 60 * 60_000;
  await Promise.all(found.filter((id) => !kept.has(id)).map(async (id) => (await old(id)) && drop(id)));
}
