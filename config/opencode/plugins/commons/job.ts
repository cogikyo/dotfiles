import { Database } from "bun:sqlite";
import { Schema } from "effect";
import { realpathSync, statSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { mailbox } from "../mail/store.ts";
import { head, scan } from "./activity.ts";
import { path } from "./events.ts";
import { batches, Build } from "./records.ts";
import { rebuild } from "./snapshot.ts";

const watch = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["watch", "idle"]),
      watch_id: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
    }),
  ),
);
const build = Schema.decodeUnknownSync(Schema.fromJsonString(Build));

async function* lines(fd: number, max: number) {
  let pending = Buffer.alloc(0);
  for await (const chunk of Bun.file(fd).stream()) {
    const bytes = Buffer.concat([pending, chunk]);
    let start = 0;
    for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, start)) {
      if (i - start >= max) throw new Error("Oversized line");
      yield bytes.toString("utf8", start, i);
      start = i + 1;
    }
    pending = bytes.subarray(start);
    if (pending.length >= max) throw new Error("Oversized line");
  }
  if (pending.length) throw new Error("Incomplete line");
}

function send(fd: number, line: string) {
  const bytes = Buffer.from(`${line}\n`);
  for (let i = 0; i < bytes.length;) i += writeSync(fd, bytes, i);
}

class Reader {
  readonly db: Database;
  private readonly opened;
  private version = 0;
  constructor(private readonly file: string) {
    this.opened = statSync(file);
    this.db = new Database(file, { readonly: true });
    try {
      this.db.run("PRAGMA busy_timeout=0");
      this.check();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  check() {
    const now = statSync(this.file);
    if (now.dev !== this.opened.dev || now.ino !== this.opened.ino) throw new Error("Source replaced");
  }

  changed() {
    this.check();
    const { data_version } = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!;
    const changed = data_version !== this.version;
    this.version = data_version;
    return changed;
  }

  begin() {
    this.db.exec("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1");
    return this.db;
  }

  [Symbol.dispose]() {
    this.db.close();
  }
}

async function read(file: string, keys: ReadonlyMap<string, string>) {
  using host = new Reader(file);
  using mail = new Reader(mailbox(file));
  using commons = new Reader(path(file));
  const view = { file, host: host.begin(), mail: mail.begin(), commons: commons.begin() };
  const copy = await rebuild(view, AbortSignal.timeout(30_000));
  if (copy.failed.size) {
    for (const id of copy.failed) if (keys.has(`person:${id}`)) throw new Error("Cannot check published person");
    const writer = view.commons
      .query(
        `SELECT 1 FROM journal j WHERE j.space='personal' AND j.session IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM event WHERE space=j.space AND topic=j.topic AND kind='close' AND seq>=j.seq)
          LIMIT 1`,
      )
      .get(JSON.stringify([...copy.failed]));
    if (writer) throw new Error("Cannot check active topic writer");
  }
  host.check();
  mail.check();
  commons.check();
  return { at: copy.at, ...copy.full };
}

async function records(file: string) {
  parentPort!.on("message", () => {
    send(4, '{"type":"dirty"}');
    parentPort!.postMessage("sent", []);
  });
  let current: { attempt: string; base: string; page: number; keys: Map<string, string> } | undefined;
  for await (const line of lines(3, 1 << 20)) {
    const { attempt, base, page, keys, final } = build(line);
    if (page === 1) current = { attempt, base, page: 0, keys: new Map() };
    if (!current || current.attempt !== attempt || current.base !== base || ++current.page !== page)
      throw new Error("Invalid build sequence");
    for (const [key, hash] of Object.entries(keys)) current.keys.set(key, hash);
    if (current.keys.size > 100_000) throw new Error("Too many records");
    if (!final) continue;
    let pages;
    try {
      pages = batches(await read(file, current.keys), current);
    } catch {
      send(4, JSON.stringify({ type: "failed", attempt }));
    }
    current = undefined;
    if (pages) for (const data of pages) send(4, data);
  }
}

type Watch = { id: string; position?: ReturnType<typeof head>; lost?: boolean };

function changes(worker: Worker) {
  let dirty = true;
  let outstanding = false;
  let last = -Infinity;
  worker.on("message", () => {
    outstanding = false;
  });
  return (changed: boolean) => {
    dirty ||= changed;
    const now = performance.now();
    if (outstanding || now - last < (dirty ? 5000 : 60_000)) return;
    outstanding = true;
    dirty = false;
    last = now;
    worker.postMessage("dirty", []);
  };
}

async function activity(file: string, worker: Worker) {
  let watching: Watch | undefined;
  const notify = changes(worker);
  let mail: Reader | undefined;
  let commons: Reader | undefined;
  let busy = false;
  function close() {
    mail?.db.close();
    commons?.db.close();
    mail = commons = undefined;
  }
  async function poll() {
    if (busy) return;
    busy = true;
    const current = watching;
    try {
      mail ??= new Reader(mailbox(file));
      commons ??= new Reader(path(file));
      const letters = mail.changed();
      const topics = commons.changed();
      notify(letters || topics);
      if (!current) return;
      const view = { file, mail: mail.db, commons: commons.db };
      const position = head(view);
      if (!current.position || current.lost) {
        current.position = position;
        if (current.lost) send(1, JSON.stringify({ type: "gap", watch_id: current.id, ...position }));
        current.lost = false;
        send(1, JSON.stringify({ type: "sync", watch_id: current.id, ...position }));
        return;
      }
      if (position.delivery === current.position.delivery && position.pulse === current.position.pulse) return;
      using host = new Reader(file);
      const result = await scan({ ...view, host: host.begin() }, current.id, current.position, position);
      host.check();
      mail.check();
      commons.check();
      if (current !== watching) return;
      for (const line of result.lines) send(1, line);
      current.position = result.position;
    } catch {
      close();
      notify(true);
      if (current) current.lost = !!current.position;
    } finally {
      busy = false;
    }
  }
  send(1, '{"type":"hello","proto":1}');
  const timer = setInterval(() => void poll(), 250);
  try {
    for await (const line of lines(0, 64 << 10)) {
      const { type, watch_id } = watch(line);
      if (type === "idle") {
        if (watching?.id === watch_id) watching = undefined;
      } else if (watching?.id !== watch_id) {
        watching = { id: watch_id };
        await poll();
      }
    }
  } finally {
    clearInterval(timer);
    close();
  }
}

if (Bun.isMainThread) {
  if (!isAbsolute(process.argv[2])) throw new Error("Expected host database path");
  const file = realpathSync(process.argv[2]);
  const worker = new Worker(import.meta.path, { workerData: file });
  worker.on("exit", () => process.exit(1));
  await activity(file, worker);
  process.exit(0);
} else {
  await records(workerData);
  process.exit(0);
}
