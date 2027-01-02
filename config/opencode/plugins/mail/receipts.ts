import { Database, SQLiteError } from "bun:sqlite";
import { closeSync, openSync, realpathSync, statSync } from "node:fs";
import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";
import { requireTopic } from "../commons/members.ts";
import { classify as spaceOf, type Space } from "../commons/policy.ts";
import { screen } from "../sessions/inventory.ts";
import { parked, proofName, waitName } from "../sessions/park.ts";
import { matches, projectResult } from "../sessions/snooze/proof.ts";
import { retag, tag } from "../sessions/tags.ts";
import { classify, Input, matchesInput, Notice, type Route, type Routing } from "./letter.ts";
import { flat, type Ledger, type Letter, leveled, type Mail, plain, read, source, Status } from "./mail.ts";
import { checkedQuotes } from "./quotes.ts";
import { bounded, exists, history, historyLimit, opened } from "./store.ts";
import { caps, type Load, type Refusal } from "./rpc.ts";
import { bodyHash, late, observe, reconcile, restore } from "./transcript.ts";
import { audit, roster, windowed } from "./archive.ts";
import { rest, starts } from "./timing.ts";
import { brakes, shelved, woken } from "./verdicts.ts";

const settling = `status IN ('step','waking','queued') OR late=${late.sweep} OR
  (status='delivered' AND unseen=1 AND repeat IS NOT NULL AND repeatID IS NULL)`;
const unsettled = `status='pending' OR ${settling}`;
const timeout = "PRAGMA busy_timeout = 2000";
const schema = `
  ${timeout};
  CREATE TABLE IF NOT EXISTS receipt (
    seq INTEGER PRIMARY KEY, host TEXT NOT NULL, id TEXT NOT NULL, origin TEXT NOT NULL,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, address TEXT NOT NULL, directory TEXT NOT NULL,
    mail TEXT NOT NULL, route TEXT NOT NULL, generation INTEGER, condition TEXT,bodyHash TEXT, owed INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', mode TEXT, attempt TEXT, floor INTEGER NOT NULL DEFAULT -1,
    hostID TEXT, hostSeq INTEGER, delivered INTEGER, repeat TEXT, repeatID TEXT,
    claimant INTEGER, started TEXT, late INTEGER NOT NULL DEFAULT 0, unseen INTEGER NOT NULL DEFAULT 0,
    UNIQUE(host, id), UNIQUE(host, origin), UNIQUE(host, hostID), UNIQUE(host, repeatID)
  );
  CREATE INDEX IF NOT EXISTS inbound ON receipt(host, recipient, status, hostSeq);
  CREATE INDEX IF NOT EXISTS outbound ON receipt(host, sender);
  CREATE INDEX IF NOT EXISTS recent_in ON receipt(host,recipient,seq);
  CREATE INDEX IF NOT EXISTS recent ON receipt(host,delivered,sender,recipient) WHERE status='delivered';
  CREATE INDEX IF NOT EXISTS pending_out ON receipt(host,sender) WHERE status NOT IN ('delivered','abandoned');
  CREATE INDEX IF NOT EXISTS peers ON receipt(host,sender,recipient) WHERE status<>'abandoned';
  CREATE INDEX IF NOT EXISTS open_in ON receipt(host,recipient) WHERE owed=1 OR unseen=1;
  CREATE INDEX IF NOT EXISTS open_out ON receipt(host,sender) WHERE owed=1 OR unseen=1;
  CREATE INDEX IF NOT EXISTS attempts ON receipt(host,attempt) WHERE attempt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS repeats ON receipt(host,repeat) WHERE repeat IS NOT NULL;
  CREATE TABLE IF NOT EXISTS audit(host TEXT NOT NULL,root TEXT NOT NULL,through INTEGER NOT NULL,PRIMARY KEY(host,root));
  CREATE TABLE IF NOT EXISTS topic_delivery(host TEXT NOT NULL,id TEXT NOT NULL,life INTEGER,PRIMARY KEY(host,id));
  CREATE TABLE IF NOT EXISTS delivery(seq INTEGER PRIMARY KEY AUTOINCREMENT,receipt INTEGER NOT NULL UNIQUE,life INTEGER);
  CREATE TRIGGER IF NOT EXISTS landed AFTER UPDATE ON receipt
    WHEN OLD.delivered IS NULL AND NEW.delivered IS NOT NULL AND NEW.status='delivered' AND NEW.sender<>NEW.recipient
      AND NOT EXISTS(SELECT 1 FROM delivery WHERE receipt=NEW.seq)
    BEGIN
      INSERT INTO delivery(receipt,life)
        VALUES(NEW.seq,(SELECT life FROM topic_delivery WHERE host=NEW.host AND id=NEW.id));
    END;
  CREATE TABLE IF NOT EXISTS roster(host TEXT NOT NULL,root TEXT NOT NULL,through INTEGER NOT NULL,carried TEXT NOT NULL,PRIMARY KEY(host,root));
  CREATE INDEX IF NOT EXISTS pending_sender ON receipt(host,sender,recipient) WHERE status='pending';
  DROP INDEX IF EXISTS active;
  CREATE INDEX IF NOT EXISTS unsettled ON receipt(host, recipient) WHERE ${unsettled};
  CREATE INDEX IF NOT EXISTS unseen ON receipt(host, recipient) WHERE unseen=1;
  CREATE INDEX IF NOT EXISTS late ON receipt(host, recipient) WHERE late>0;
  CREATE INDEX IF NOT EXISTS unread ON receipt(host, recipient) WHERE status NOT IN ('delivered','abandoned');
  CREATE INDEX IF NOT EXISTS replies ON receipt(host, sender, recipient, json_extract(mail,'$.replyTo'));
  CREATE INDEX IF NOT EXISTS by_topic ON receipt(host,mail ->> '$.topicSpace',mail ->> '$.topic') WHERE mail ->> '$.topic' IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS wake ON receipt(host, recipient) WHERE status IN ('waking','queued');
  DROP TABLE IF EXISTS triage;
  CREATE TABLE IF NOT EXISTS verdict (host TEXT NOT NULL, id TEXT NOT NULL, park INTEGER NOT NULL,
    started INTEGER NOT NULL, until INTEGER NOT NULL, decision TEXT, note TEXT, ms INTEGER, PRIMARY KEY(host,id,park));
  CREATE INDEX IF NOT EXISTS leased ON verdict(host, until) WHERE until>0;
`;
const added = { retry: "INTEGER", woke: "INTEGER", model: "TEXT", error: "TEXT" };

const decode = Schema.decodeUnknownSync(Input, { onExcessProperty: "error" });
const notice = Schema.decodeUnknownSync(Notice, { onExcessProperty: "error" });
const capacity = caps.unread;
const control = 8;
const page = 32;
type Call = { sessionID: string; messageID: string; id: string };
export type Request = { sessionID: string; at: number; condition: string; project?: string; lasting?: true };
type Run = { sessionID: string; messageID: string; automation?: { id: string } };
export type Row = {
  seq: number;
  origin: string;
  address: string;
  directory: string;
  mail: string;
  bodyHash: string | null;
  route: Route;
  generation: number | null;
  condition: string | null;
  status: typeof Status.Type | "abandoned";
  mode: "step" | "wake" | null;
  attempt: string | null;
  floor: number;
  hostID: string | null;
  hostSeq: number | null;
  delivered: number | null;
  repeat: string | null;
  repeatID: string | null;
  claimant: number | null;
  started: string | null;
  late: number;
  unseen: number;
};
export type Receipt = Omit<Row, "mail"> & { mail: Mail };
export type Outcome = (root: string, attempt: string) => "unpublished" | "in-flight" | "unknown";
export type Recovery = { inspect: boolean; sweep: boolean };

const unpack = (row: Row): Receipt => ({ ...row, mail: leveled<Mail>(JSON.parse(row.mail)) });
export const origin = (call: Call) => JSON.stringify([call.sessionID, call.messageID, call.id]);
const renewal = `
  UPDATE receipt SET generation=?5 WHERE seq=(
    SELECT seq FROM receipt r WHERE host=?1 AND sender=?2 AND recipient=?3 AND route='request'
      AND (mail ->> '$.body'=?4 OR bodyHash=?6) AND status NOT IN ('abandoned','ambiguous') AND NOT EXISTS (
        SELECT 1 FROM receipt WHERE host=?1 AND sender=?3 AND recipient=?2 AND status<>'abandoned'
          AND json_extract(mail,'$.replyTo')=r.id)
    ORDER BY seq DESC LIMIT 1) RETURNING id`;

export const requestOrigin = (sender: string, generation: string | number) => JSON.stringify([sender, generation]);
const reminderOrigin = (note: number) => JSON.stringify(["commons", note]);
const topicLetter = (mail: Mail) => mail.topicSpace && mail.topic && mail.from !== mail.to;
export const requested = (row: Receipt) => row.route === "request" || row.route === "snooze";
export const completion = (row: Receipt) => row.route === "completion" || row.route === "result";
export const exact = (row: Receipt) => requested(row) || completion(row);
export const urgent = (row: Receipt) => row.mail.level === "urgent" && !exact(row);
export const located = (location: { directory: string; workspaceID?: string | null }) =>
  location.workspaceID != null || statSync(location.directory, { throwIfNoEntry: false })?.isDirectory();

const endpoint = `
  SELECT directory, workspace_id AS workspaceID, title, time_created AS created, metadata
  FROM session_v2 WHERE id = ? AND json_type(metadata, '$.automation') IS NULL`;

export function root(db: Database, id: string) {
  type Root = {
    directory: string;
    workspaceID: string | null;
    title: string | null;
    created: number;
    metadata: string | null;
  };
  const row = db.query<Root, [string]>(endpoint).get(id);
  if (!row) throw new Error("mail: unavailable session");
  const metadata: Record<string, unknown> = JSON.parse(row.metadata ?? "{}");
  return { ...row, metadata, name: flat(plain({ title: row.title ?? undefined, time: { created: row.created } })) };
}

const named = (title?: string | null) => retag(title ?? "", { flags: [] });

function unopened(db: Database, id: string, hidden: ReadonlySet<string>) {
  const row = db
    .query<{ title: string | null; parent: string | null; archived: number }, [string]>(
      "SELECT title, parent_id AS parent, time_archived IS NOT NULL AS archived FROM session_v2 WHERE id=?",
    )
    .get(id);
  if (!row || hidden.has(id)) return { why: "is not a known session", next: "check the ID" };
  if (row.parent) return { why: "is a child session", next: `go through its parent ${row.parent}` };
  const next = "mail its Owner or drop the note";
  if (id.startsWith("ses_aut_")) return { why: "is an automation run", next };
  const state = row.archived ? "archived" : (tag(row.title ?? undefined)?.state ?? "closed");
  return { why: state === "research" ? "is closed as research" : `is ${state}`, next };
}

function destination(
  db: Database,
  input: typeof Input.Type,
  from: string,
  { roots, hidden }: ReturnType<typeof screen>,
) {
  const address = input.to;
  if (roots.has(address)) return address;
  if (!address.startsWith("ses_")) {
    const all = [...screen(db).roots];
    const found = all.filter(([, row]) => named(row.title) === address);
    if (found.length === 1) return found[0][0];
    const needle = address.toLowerCase();
    const close = found.length
      ? found
      : all.filter(([, row]) => {
          const name = named(row.title).toLowerCase();
          return name && (name.includes(needle) || needle.includes(name));
        });
    const list = close
      .slice(0, 8)
      .map(([id, row]) => `\n- "${flat(named(row.title))}" (${id})`)
      .join("");
    throw new Error(`mail: expected one open recipient; use its session ID${list}`);
  }
  if (!input.replyTo && !hidden.has(address)) {
    const closed = db
      .query<{ title: string }, [string]>(
        "SELECT title FROM session_v2 WHERE id=? AND parent_id IS NULL AND time_archived IS NULL",
      )
      .get(address);
    if (closed && tag(closed.title)?.state === "closed") {
      const target = root(db, address);
      const matches = [...screen(db).roots].filter(([id, row]) => {
        if (id === from || !named(row.title) || named(row.title) !== named(closed.title)) return false;
        const peer = root(db, id);
        return (
          peer.directory === target.directory &&
          peer.workspaceID === target.workspaceID &&
          peer.created > target.created
        );
      });
      if (matches.length === 1)
        throw new Error(
          `mail: ${address} is closed; possible replacement, not mailed: ${matches[0][0]}. Check its handoff before retrying.`,
        );
    }
  }
  const { why, next } = unopened(db, address, hidden);
  throw new Error(`mail: recipient ${address} ${why}; ${next}`);
}

export async function topicAddress(file: string, from: string, input: typeof Input.Type, signal: AbortSignal) {
  const { directory, to, receiver } = opened(file, (db) => {
    db.run("BEGIN");
    const visible = screen(db, [from, input.to]);
    if (!visible.roots.has(from)) throw new Error("mail: unavailable topic sender");
    const id = destination(db, input, from, visible);
    return { directory: root(db, from).directory, to: id, receiver: root(db, id).directory };
  });
  const space = await spaceOf(directory, signal);
  if (receiver !== directory && (await spaceOf(receiver, signal)) !== space)
    throw new Error("mail: a topic needs both sessions in the same space. Omit topic to send without it.");
  return { directory, to, receiver, space };
}
type Address = Awaited<ReturnType<typeof topicAddress>>;

function retry(row: Receipt, input: typeof Input.Type, request?: Request) {
  if (row.status === "abandoned") throw new Error("mail: abandoned Park request");
  if (row.bodyHash && bodyHash(input.body) === row.bodyHash) row.mail = { ...row.mail, body: input.body };
  if (!matchesInput(row.mail, row.address, input) || (request && row.condition !== request.condition))
    throw new Error("mail: this origin already has a different letter");
  return row.mail;
}

function legacy(old: Letter): Letter {
  return old.parked ? old : { ...old, hostMessageID: old.mail.id };
}

function letter(row: Receipt): Letter | undefined {
  if (row.status === "abandoned") return;
  const delivered = row.status === "delivered";
  return {
    mail: row.mail,
    status: row.status,
    parked: !delivered,
    ...(delivered && { hostMessageID: row.hostID!, delivered: row.delivered! }),
  };
}

export function saved(db: Database, row: Receipt) {
  if (row.route === "snooze") return !!matches(db, row);
  const owner = db.query<{ metadata: string | null }, [string]>(endpoint).get(row.mail.from);
  if (!owner?.metadata) return false;
  const park = parked(JSON.parse(owner.metadata));
  return (
    park?.at === row.generation &&
    park.wake.kind === "blocked" &&
    park.wake.condition === row.condition &&
    park.wake.request === row.mail.id &&
    park.wake.on === row.mail.to
  );
}

export class Receipts {
  readonly backlog = new Set<string>();
  readonly host: string;
  readonly db: Database;
  received?: (id: string, wake?: boolean) => void;
  alert?: (id: string) => void;
  feedback?: (mail: Mail) => Promise<string | undefined>;
  private wal = false;

  constructor(host: string, file: string) {
    this.host = realpathSync(host);
    const selected = statSync(this.host);
    const store = statSync(file, { throwIfNoEntry: false });
    if (store && store.dev === selected.dev && store.ino === selected.ino)
      throw new Error("mail: separate store required");
    if (!store && file !== ":memory:") closeSync(openSync(file, "a", 0o600));
    this.db = new Database(file, { create: true });
    this.db.exec(schema);
    this.widen();
    this.upgrade();
  }

  private widen() {
    this.db
      .transaction(() => {
        const columns = this.db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('verdict')").all();
        const present = new Set(columns.map(({ name }) => name));
        for (const [name, type] of Object.entries(added))
          if (!present.has(name)) this.db.run(`ALTER TABLE verdict ADD COLUMN ${name} ${type}`);
        this.db.run("CREATE INDEX IF NOT EXISTS woke ON verdict(host, woke) WHERE woke IS NOT NULL");
      })
      .immediate();
  }

  private impatient<T>(run: () => T) {
    this.db.run("PRAGMA busy_timeout = 0");
    try {
      return run();
    } catch (error) {
      if (!(error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY"))) throw error;
    } finally {
      this.db.run(timeout);
    }
  }

  upgrade() {
    if (this.wal) return;
    const mode = this.impatient(() =>
      this.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get(),
    )?.journal_mode;
    if (mode !== "wal") return;
    this.db.run("PRAGMA synchronous = NORMAL");
    this.wal = true;
  }

  private transaction<T>(run: (db: Database) => T) {
    return this.db.transaction(() =>
      opened(this.host, (db) => {
        db.run("BEGIN");
        return run(db);
      }),
    );
  }

  atomic<T>(run: (db: Database) => T) {
    return this.transaction(run).immediate();
  }

  snapshot<T>(run: (db: Database) => T) {
    return this.transaction(run).deferred();
  }

  send(call: Call, input: typeof Input.Type) {
    return this.post(call, input).mail;
  }

  post(call: Call, input: typeof Input.Type, here?: Address) {
    if (!call.messageID || !call.id) throw new Error("mail: missing sender call");
    return this.save(call.sessionID, origin(call), decode(input), here);
  }

  notice({ sessionID, messageID, automation }: Run, input: typeof Notice.Type) {
    if (!automation?.id) throw new Error("mail_notice: only an automation may call this tool");
    const { id } = automation;
    const { subject, body, work } = notice(input);
    return this.atomic((db) => {
      const owner = db
        .query<{ name: string; run: number }, [string, string]>(
          `SELECT name, run_count+1 AS run FROM automation
         WHERE id=? AND session_id=? AND action ->> '$.type'='code'`,
        )
        .get(id, sessionID);
      if (!owner || owner.name === proofName || owner.name === waitName || messageID !== `msg_${id}_${owner.run}`)
        throw new Error("mail_notice: not an eligible code automation run");
      if (!screen(db, [sessionID]).roots.has(sessionID)) throw new Error("mail_notice: unavailable owner");
      const target = root(db, sessionID);
      if (!located(target)) throw new Error("mail_notice: owner location unavailable");
      const key = JSON.stringify(["notice", id, messageID]);
      const prior = this.db
        .query<{ id: string }, [string, string]>("SELECT id FROM receipt WHERE host=? AND origin=?")
        .get(this.host, key);
      if (prior) return { receipt: prior.id, duplicate: true };
      this.capacity(db, sessionID, "notice");
      const mail: Mail = {
        subject,
        body,
        source,
        level: work ? "important" : "update",
        id: SessionMessage.ID.create(),
        kind: "info",
        from: sessionID,
        to: sessionID,
        sender: flat(owner.name),
        recipient: target.name,
        sent: Date.now(),
        automation: { id, ...owner, ...(work && { work }) },
      };
      this.insert({ key, address: sessionID, directory: target.directory }, mail, { route: "notice" });
      return { receipt: mail.id, duplicate: false };
    });
  }

  reminded(note: number) {
    return !!this.db.query("SELECT 1 FROM receipt WHERE host=? AND origin=?").get(this.host, reminderOrigin(note));
  }

  recheck(
    note: number,
    sessionID: string,
    here: { directory: string; space: Space },
    input: { topic: string; body: string },
  ) {
    return this.atomic((db) => {
      if (this.reminded(note) || !screen(db, [sessionID]).roots.has(sessionID)) return;
      const target = root(db, sessionID);
      if (target.directory !== here.directory || !located(target)) return;
      const key = reminderOrigin(note);
      this.capacity(db, sessionID, "info");
      const mail: Mail = {
        source,
        kind: "info",
        level: "important",
        id: SessionMessage.ID.create(),
        sent: Date.now(),
        from: sessionID,
        to: sessionID,
        sender: "Board reminder",
        recipient: target.name,
        subject: `Review ${input.topic} before it expires`,
        topic: input.topic,
        topicSpace: here.space,
        body: input.body,
      };
      this.insert({ key, address: sessionID, directory: target.directory }, mail, { route: "info" });
      return mail.id;
    });
  }

  request(request: Request, input: Pick<Mail, "to" | "subject" | "body">) {
    if (!request.condition.trim() || request.condition.length > 3000 || !Number.isSafeInteger(request.at))
      throw new Error("mail: invalid Park generation");
    const { to, subject, body } = input;
    const kept = request.lasting && this.renew(request, input);
    if (kept) return kept;
    return this.save(
      request.sessionID,
      requestOrigin(request.sessionID, request.project ?? request.at),
      decode({ to, subject, body, kind: "info" }),
      request,
    ).mail;
  }

  private renew({ sessionID, at }: Request, { to, body }: Pick<Mail, "to" | "body">) {
    return this.atomic((db) => {
      const row = this.db
        .query<{ id: string }, [string, string, string, string, number, string]>(renewal)
        .get(this.host, sessionID, to, body, at, bodyHash(body));
      return row && this.find(row.id, db)?.mail;
    });
  }

  withdraw(id: string) {
    this.db.run(
      "UPDATE receipt SET route='info',generation=NULL,condition=NULL WHERE host=? AND id=? AND route='request'",
      [this.host, id],
    );
  }

  issued(id: string, generation: number, condition: string) {
    const row = this.stored(id);
    return (
      !row ||
      (row.route === "request" &&
        row.status !== "abandoned" &&
        row.generation === generation &&
        row.condition === condition)
    );
  }

  abandon(request: Request, id: string) {
    return this.atomic((db) => {
      const row = this.find(id, db);
      if (
        !row ||
        row.route !== "request" ||
        row.status !== "pending" ||
        row.mail.from !== request.sessionID ||
        row.generation !== request.at ||
        row.condition !== request.condition ||
        saved(db, row)
      )
        return false;
      this.db.run("UPDATE receipt SET status='abandoned' WHERE seq=?", [row.seq]);
      return true;
    });
  }

  private capacity(db: Database, to: string, route: Route) {
    const { count } = this.db
      .query<{ count: number }, [string, string]>(
        `SELECT count(*) AS count FROM receipt WHERE host=? AND recipient=? AND status NOT IN ('delivered','abandoned')`,
      )
      .get(this.host, to)!;
    const old = db
      .query<
        { count: number },
        [string]
      >(`SELECT count(*) AS count FROM session_inbox WHERE session_id=? AND type='synthetic'
      AND payload ->> '$.metadata.source'='mail' AND json_type(payload,'$.metadata.intake') IS NULL`)
      .get(to)!;
    const reserved = route === "request" || route === "completion" || route === "snooze" || route === "result";
    if (count + old.count >= capacity - (reserved ? 0 : control)) throw new Error("mail: inbox full; not received");
  }

  private save(from: string, key: string, input: typeof Input.Type, context?: Request | Address) {
    const request = context && "condition" in context ? context : undefined;
    const result = this.atomic((db) => {
      const existing = this.db
        .query<Row, [string, string]>("SELECT * FROM receipt WHERE host=? AND origin=?")
        .get(this.host, key);
      const { roots, hidden } = screen(db, [from, input.to]);
      if (hidden.has(from)) throw new Error("mail: unavailable session");
      if (existing) {
        const row = unpack(existing);
        if (screen(db, [row.mail.to]).hidden.has(row.mail.to)) throw new Error("mail: unavailable session");
        return { mail: retry(row, input, request), fresh: false };
      }
      if (!roots.has(from))
        throw new Error(`mail: this session, ${from}, ${unopened(db, from, hidden).why} and can't send; drop the note`);
      const to = destination(db, input, from, { roots, hidden });
      if (from === to) throw new Error("mail: a session cannot mail itself");
      const caller = root(db, from);
      const target = root(db, to);
      if (!located(target)) throw new Error("mail: target location unavailable");
      const here = context && "space" in context ? context : undefined;
      let life: number | undefined;
      if (input.topic) {
        if (!here || here.directory !== caller.directory || here.to !== to || here.receiver !== target.directory)
          throw new Error("mail: check the topic from both sessions' current directories");
        life = requireTopic(this.host, db, here.space, input.topic);
      }
      const draft: Omit<Mail, "level"> = {
        ...input,
        ...(input.topic && here && { topicSpace: here.space }),
        source,
        id: SessionMessage.ID.create(),
        from,
        sender: caller.name,
        to,
        recipient: target.name,
        sent: Date.now(),
      };
      const history = input.replyTo ? this.correspondence(db, from, to, input.replyTo) : undefined;
      const reply = input.completed && input.replyTo && this.find(input.replyTo, db);
      const route: Routing | Error = request
        ? { route: request.project ? "snooze" : "request", at: request.at, condition: request.condition }
        : reply && reply.route === "snooze"
          ? projectResult(db, reply, draft, history)
          : classify(history, draft, target.metadata);
      if (route instanceof Error) return route;
      if (
        route.route === "result" &&
        this.db
          .query(`SELECT 1 FROM receipt WHERE host=? AND sender=? AND recipient=?
        AND route='result' AND status<>'abandoned' AND mail ->> '$.replyTo'=? LIMIT 1`)
          .get(this.host, from, to, input.replyTo!)
      )
        throw new Error("mail: this project request already has a result");
      const quotes = checkedQuotes(db, input.body, { from, to });
      const mail: Mail = {
        ...draft,
        level: input.level ?? (route.route === "info" ? "standard" : "important"),
        ...(quotes.length && { quotes }),
      };
      if (route.route === "completion" && !this.issued(mail.replyTo!, route.at, route.condition))
        throw new Error("mail: request does not match this Park generation");
      this.capacity(db, to, route.route);
      this.insert({ key, address: input.to, directory: caller.directory }, mail, route);
      if (life) this.db.run("INSERT INTO topic_delivery(host,id,life) VALUES(?,?,?)", [this.host, mail.id, life]);
      return { mail, fresh: true, park: shelved(to, target.metadata) ? parked(target.metadata) : undefined };
    });
    if (result instanceof Error) throw result;
    return result;
  }

  private insert(
    { key, address, directory }: { key: string; address: string; directory: string },
    mail: Mail,
    route: Routing,
  ) {
    this.db.run(
      `INSERT INTO receipt (host,id,origin,sender,recipient,address,directory,mail,route,generation,condition,owed)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        this.host,
        mail.id,
        key,
        mail.from,
        mail.to,
        address,
        directory,
        JSON.stringify(mail),
        route.route,
        route.at ?? null,
        route.condition ?? null,
        Number(mail.kind === "ask"),
      ],
    );
    if (mail.replyTo)
      this.db.run("UPDATE receipt SET owed=0 WHERE host=? AND id=? AND sender=? AND recipient=?", [
        this.host,
        mail.replyTo,
        mail.to,
        mail.from,
      ]);
  }

  private stored(id: string) {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM receipt WHERE host=? AND id=?").get(this.host, id);
    return row && unpack(row);
  }

  find(id: string, db?: Database) {
    const item = this.stored(id);
    if (!item) return;
    if (item.bodyHash) {
      if (db) restore(db, item);
      else opened(this.host, (host) => restore(host, item));
    }
    return item;
  }

  loadable({ sessionID, receipt }: Load, hidden: ReadonlySet<string>): Receipt | Refusal {
    const stored = this.db
      .query<Row & { sender: string }, [string, string, string]>(`SELECT * FROM receipt
        WHERE host=? AND id=? AND recipient=? AND status NOT IN ('delivered','abandoned')`)
      .get(this.host, receipt, sessionID);
    if (!stored || hidden.has(stored.sender)) return "mail_gone";
    const row = unpack(stored);
    if (!read(row.mail) || row.mail.id !== receipt || row.mail.to !== sessionID || row.mail.from !== stored.sender)
      return "mail_unready";
    if (row.status === "ambiguous") return "mail_uncertain";
    if (
      row.status !== "pending" ||
      this.db
        .query("SELECT 1 FROM receipt WHERE host=? AND recipient=? AND status IN ('waking','queued')")
        .get(this.host, sessionID)
    )
      return "mail_moving";
    return exact(row) ? "mail_control" : row;
  }

  correspondence(db: Database, recipient: string, sender: string, id: string): Ledger {
    const prior = this.stored(id);
    const empty = { received: [], sent: [], unreachable: [] };
    if (!prior) {
      const row = db
        .query<{ meta: string }, [string, string, string]>(`SELECT data -> '$.metadata' AS meta FROM session_message
        WHERE session_id=?1 AND id=?2 AND type='synthetic' AND json_type(data,'$.metadata.intake') IS NULL
          AND data ->> '$.metadata.to'=?1 AND data ->> '$.metadata.from'=?3
          AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE id=?2)`)
        .get(recipient, id, sender);
      const mail = row?.meta && read(JSON.parse(row.meta));
      if (!mail || mail.id !== id) return empty;
      if (mail.kind === "ask") return this.view(db, recipient);
      return { ...empty, received: [{ mail, parked: false, hostMessageID: id }] };
    }
    if (prior.mail.from !== sender || prior.mail.to !== recipient || prior.route === "notice") return empty;
    this.reconcile(db, [prior]);
    const incoming = letter(prior);
    if (!incoming || incoming.parked) return empty;
    if (prior.mail.kind !== "ask") return { ...empty, received: [incoming] };
    const answer = this.db
      .query<Row, [string, string, string, string]>(`SELECT * FROM receipt WHERE host=? AND sender=? AND recipient=?
      AND json_extract(mail,'$.replyTo')=? AND status<>'abandoned' LIMIT 1`)
      .get(this.host, recipient, sender, id);
    const sent = answer && letter(unpack(answer));
    const replies = sent ? [sent] : this.answers(db, recipient, id);
    return { received: [incoming], sent: replies, unreachable: [] };
  }

  private answers(db: Database, id: string, ask: string) {
    const { found } = roster(this, db, id, true);
    return history(id, db, found).sent.filter(({ mail }) => mail.replyTo === ask);
  }

  wakes(id: string, db?: Database): boolean {
    const rows = this.db
      .query<Row, [string, string]>("SELECT * FROM receipt WHERE host=? AND recipient=? AND status='pending'")
      .all(this.host, id)
      .map(unpack);
    if (!rows.length) return false;
    if (!db) return opened(this.host, (host) => this.wakes(id, host));
    const idle = rest(db, id);
    const resting = brakes(this);
    return rows.some((row) => {
      if (completion(row) || (!resting(id, row.mail) && woken(this, row.mail.id, idle.phase))) return true;
      return !idle.held && (exact(row) ? saved(db, row) : starts(row.mail, idle));
    });
  }

  ready(id: string) {
    if (
      this.db
        .query(`SELECT 1 FROM receipt WHERE host=?1 AND recipient=?2 AND status IN ('pending','step','waking','queued')
      UNION ALL SELECT 1 FROM receipt WHERE host=?1 AND recipient=?2 AND unseen=1 LIMIT 1`)
        .get(this.host, id)
    )
      return true;
    const last = this.db
      .query<{ seq: number | null }, [string, string]>(`SELECT max(hostSeq) AS seq FROM receipt
      WHERE host=? AND recipient=? AND status='delivered'`)
      .get(this.host, id)?.seq;
    if (last == null) return false;
    const answered = "SELECT 1 FROM session_message WHERE session_id=? AND type='assistant' AND seq>? LIMIT 1";
    return opened(this.host, (db) => !db.query(answered).get(id, last));
  }

  targets(after = "") {
    const roots = this.db
      .query<{ recipient: string }, [string, string]>(`SELECT DISTINCT recipient FROM receipt
      WHERE host=? AND recipient>? AND (${unsettled})
      ORDER BY recipient LIMIT ${page}`)
      .all(this.host, after)
      .map(({ recipient }) => recipient);
    const afterID = roots.length === page ? roots.at(-1)! : "";
    if (!roots.length) return { roots, after: afterID };
    const eligible = opened(this.host, (db) => {
      const live = screen(db, roots).roots;
      return roots.filter((id) => (this.outstanding(id) && exists(db, id)) || (live.has(id) && this.wakes(id, db)));
    });
    return { roots: eligible, after: afterID };
  }

  outstanding(id: string) {
    return !!this.db
      .query(`SELECT 1 FROM receipt WHERE host=? AND recipient=? AND (${settling}) LIMIT 1`)
      .get(this.host, id);
  }

  reverted(id: string) {
    const missing = this.snapshot((db) => {
      if (!exists(db, id)) return [];
      const known = this.db
        .query<{ hostID: string; repeatID: string | null }, [string, string]>(`
          SELECT hostID,repeatID FROM receipt WHERE host=? AND recipient=? AND status='delivered' ORDER BY hostSeq DESC LIMIT ${capacity}`)
        .all(this.host, id);
      const present = db.query("SELECT 1 FROM session_message WHERE id=? AND session_id=?");
      return known.filter((row) => !present.get(row.hostID, id) || (row.repeatID && !present.get(row.repeatID, id)));
    });
    if (missing.length)
      this.db.run(
        `UPDATE receipt SET status='ambiguous',unseen=0,late=0 WHERE host=? AND recipient=? AND status='delivered'
      AND hostID IN (SELECT value FROM json_each(?))`,
        [this.host, id, JSON.stringify(missing.map((row) => row.hostID))],
      );
  }

  detach(id: string, park?: number) {
    this.db.run(
      `UPDATE receipt SET route='info',generation=NULL,condition=NULL
        WHERE host=? AND recipient=? AND status='pending' AND route='completion' AND generation IS NOT ?`,
      [this.host, id, park ?? null],
    );
  }

  incoming(id: string, since: number) {
    return bounded(
      this.db
        .query<Row, [string, string, number]>(`SELECT * FROM receipt WHERE seq IN (
          SELECT seq FROM receipt INDEXED BY unread WHERE host=?1 AND recipient=?2
            AND status NOT IN ('delivered','abandoned') AND status<>'ambiguous'
          UNION SELECT seq FROM receipt WHERE host=?1 AND recipient=?2 AND late>0
          UNION SELECT seq FROM receipt WHERE host=?1 AND recipient=?2 AND unseen=1
          UNION SELECT seq FROM receipt WHERE host=?1 AND recipient=?2 AND status='delivered' AND hostSeq>?3
        ) ORDER BY seq LIMIT ${historyLimit + 1}`)
        .all(this.host, id, since),
    ).map(unpack);
  }

  unread(db: Database, id: string, mode: "snapshot" | "preview") {
    const rows = bounded(
      this.db
        .query<
          Row & { id: string; sender: string },
          [string, string]
        >(`SELECT * FROM receipt WHERE host=? AND recipient=?
      AND status NOT IN ('delivered','abandoned') LIMIT ${historyLimit + 1}`)
        .all(this.host, id),
    ).map((row) => {
      const item = unpack(row);
      if (
        mode === "preview" &&
        (!read(item.mail) ||
          !Schema.is(Status)(item.status) ||
          item.mail.id !== row.id ||
          item.mail.from !== row.sender ||
          item.mail.to !== id)
      )
        throw new Error("mail: incomplete receipt");
      return item;
    });
    this.reconcile(
      db,
      rows.filter((row) => row.status !== "pending"),
      undefined,
      mode,
    );
    return rows.flatMap((row) => (requested(row) && row.status === "pending" && !saved(db, row) ? [] : [letter(row)!]));
  }

  reconcile(db: Database, rows: Receipt[], outcome?: Outcome, mode: "persist" | "snapshot" | "preview" = "persist") {
    let changed = false;
    const candidates = rows.filter((row) => row.status !== "abandoned" && (row.status !== "ambiguous" || row.late));
    const evidence = observe(db, candidates, this, mode !== "preview");
    for (const row of candidates) {
      const found = evidence.get(row);
      if (found === "deferred") {
        row.status = "ambiguous";
        continue;
      }
      if (
        row.late &&
        found?.state === "queued" &&
        this.db
          .query(`SELECT 1 FROM receipt WHERE host=? AND recipient=? AND status IN ('waking','queued')`)
          .get(this.host, row.mail.to)
      )
        continue;
      const updated = reconcile(db, row, found, outcome);
      const archive = row.status === "delivered" && !row.bodyHash;
      if (!updated && !archive) continue;
      changed = true;
      if (mode !== "persist") continue;
      if (archive) row.bodyHash = bodyHash(row.mail.body);
      if (row.status === "delivered" && topicLetter(row.mail))
        this.db.run("INSERT OR IGNORE INTO topic_delivery(host,id) VALUES(?,?)", [this.host, row.mail.id]);
      this.db.run(
        `UPDATE receipt SET status=?,hostID=?,hostSeq=?,delivered=?,repeat=?,repeatID=?,unseen=?,late=?,claimant=NULL,started=NULL,
         mail=CASE WHEN ? THEN json_set(mail,'$.body','') ELSE mail END,bodyHash=? WHERE seq=?`,
        [
          row.status,
          row.hostID,
          row.hostSeq,
          row.delivered,
          row.repeat,
          row.repeatID,
          row.unseen,
          row.late,
          Number(archive),
          row.bodyHash,
          row.seq,
        ],
      );
    }
    return changed;
  }

  recover(id: string, outcome: Outcome, step = false, signal?: Recovery) {
    if (
      !step &&
      !signal?.inspect &&
      !this.outstanding(id) &&
      !this.db.query("SELECT 1 FROM receipt WHERE host=? AND recipient=? AND late>0").get(this.host, id)
    )
      return false;
    const changed = this.atomic((db) => {
      if (signal?.sweep)
        this.db.run(`UPDATE receipt SET late=${late.event} WHERE host=? AND recipient=? AND late=${late.sweep}`, [
          this.host,
          id,
        ]);
      const last = "SELECT coalesce(max(seq),-1) AS seq FROM session_message WHERE session_id=? AND type='assistant'";
      const since = step ? db.query<{ seq: number }, [string]>(last).get(id)!.seq : Number.MAX_SAFE_INTEGER;
      const rows = this.incoming(id, since).filter((row) => row.status !== "pending");
      return this.reconcile(db, rows, outcome);
    });
    return audit(this, id) || changed;
  }

  catchUp() {
    let changed = false;
    for (const id of [...this.backlog].slice(0, 4)) {
      this.backlog.delete(id);
      const advanced = this.atomic((db) => roster(this, db, id, true).changed);
      if (audit(this, id) || advanced || !this.backlog.has(id)) changed = true;
    }
    return changed;
  }

  ledger(id: string) {
    const { snapshot, changed } = this.snapshot((db) => this.read(db, id, false));
    if (!changed) return snapshot;
    return this.impatient(() => this.atomic((db) => this.view(db, id))) ?? snapshot;
  }

  view(db: Database, id: string, handoff?: string): Ledger {
    return this.read(db, id, true, handoff).snapshot;
  }

  private read(db: Database, id: string, persist: boolean, handoff?: string) {
    if (screen(db, [id]).hidden.has(id)) throw new Error("mail: unavailable session");
    const { found: listed, changed: advanced } = roster(this, db, id, persist);
    const old = history(id, db, listed, handoff);
    const found = windowed(this, id, old, handoff).map(unpack);
    const ends = [...old.received, ...old.sent, ...found].flatMap(({ mail }) => [mail.from, mail.to]);
    const { hidden, roots } = screen(db, new Set(ends));
    const rows = found.filter(({ mail }) => roots.has(mail.to) || exists(db, mail.to));
    const changed = this.reconcile(
      db,
      rows.filter((row) => row.status !== "pending"),
      undefined,
      persist ? "persist" : "snapshot",
    );
    const ids = new Set(rows.map(({ mail }) => mail.id));
    const received = old.received.filter(({ mail }) => !hidden.has(mail.from) && !ids.has(mail.id)).map(legacy);
    const sent = old.sent.filter(({ mail }) => !hidden.has(mail.to) && !ids.has(mail.id)).map(legacy);
    for (const row of rows) {
      const { mail } = row;
      if (hidden.has(mail.from) || hidden.has(mail.to)) continue;
      if (row.status === "abandoned" || (requested(row) && row.status === "pending" && !saved(db, row))) continue;
      (mail.to === id ? received : sent).push(letter(row)!);
    }
    const peers = new Set([...received.map(({ mail }) => mail.from), ...sent.map(({ mail }) => mail.to)]);
    const unreachable = [...peers].filter((peer) => !roots.has(peer));
    return { snapshot: { received, sent, unreachable }, changed: changed || advanced };
  }
}
