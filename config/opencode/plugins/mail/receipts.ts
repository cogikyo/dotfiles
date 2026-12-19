import { Database, SQLiteError } from "bun:sqlite";
import { closeSync, openSync, realpathSync, statSync } from "node:fs";
import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";
import { screen } from "../sessions/inventory.ts";
import { parked } from "../sessions/park.ts";
import { retag } from "../sessions/tags.ts";
import { classify, Input, matchesInput, type Route, type Routing } from "./letter.ts";
import { flat, type Ledger, type Letter, type Mail, plain, source, type Status } from "./mail.ts";
import { history, opened } from "./store.ts";
import { observe, reconcile } from "./transcript.ts";

const active = `status IN ('step','waking','queued') OR (status='pending' AND route <> 'info')`;
const timeout = "PRAGMA busy_timeout = 2000";
const schema = `
  ${timeout};
  CREATE TABLE IF NOT EXISTS receipt (
    seq INTEGER PRIMARY KEY, host TEXT NOT NULL, id TEXT NOT NULL, origin TEXT NOT NULL,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, address TEXT NOT NULL, directory TEXT NOT NULL,
    mail TEXT NOT NULL, route TEXT NOT NULL, generation INTEGER, condition TEXT,
    status TEXT NOT NULL DEFAULT 'pending', mode TEXT, attempt TEXT, floor INTEGER NOT NULL DEFAULT -1,
    hostID TEXT, hostSeq INTEGER, delivered INTEGER, repeat TEXT, repeatID TEXT,
    claimant INTEGER, late INTEGER NOT NULL DEFAULT 0, unseen INTEGER NOT NULL DEFAULT 0,
    UNIQUE(host, id), UNIQUE(host, origin), UNIQUE(host, hostID), UNIQUE(host, repeatID)
  );
  CREATE INDEX IF NOT EXISTS inbound ON receipt(host, recipient, status, hostSeq);
  CREATE INDEX IF NOT EXISTS outbound ON receipt(host, sender);
  CREATE INDEX IF NOT EXISTS active ON receipt(host, recipient) WHERE ${active};
  CREATE INDEX IF NOT EXISTS unseen ON receipt(host, recipient) WHERE unseen=1;
  CREATE INDEX IF NOT EXISTS late ON receipt(host, recipient) WHERE late=1;
  CREATE UNIQUE INDEX IF NOT EXISTS wake ON receipt(host, recipient) WHERE status IN ('waking','queued');
  CREATE TABLE IF NOT EXISTS triage (snapshot TEXT PRIMARY KEY, started INTEGER NOT NULL, running INTEGER NOT NULL,
    host TEXT NOT NULL, recipient TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS window ON triage(started);
  CREATE INDEX IF NOT EXISTS snapshots ON triage(host,recipient);
`;

const decode = Schema.decodeUnknownSync(Input, { onExcessProperty: "error" });
const capacity = 256;
const control = 8;
const page = 32;
type Call = { sessionID: string; messageID: string; id: string };
type Request = { sessionID: string; at: number; condition: string };
type Row = {
  seq: number;
  origin: string;
  address: string;
  directory: string;
  mail: string;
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
  late: number;
  unseen: number;
};
export type Receipt = Omit<Row, "mail"> & { mail: Mail };
export type Outcome = (root: string, attempt: string) => "unpublished" | "in-flight" | "unknown";

const unpack = (row: Row): Receipt => ({ ...row, mail: JSON.parse(row.mail) });
export const origin = (call: Call) => JSON.stringify([call.sessionID, call.messageID, call.id]);
export const exact = (row: Receipt) => row.route === "request" || row.route === "completion";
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

function destination(address: string, roots: ReturnType<typeof screen>["roots"]) {
  if (address.startsWith("ses_")) return address;
  const found = [...roots].filter(([, row]) => retag(row.title ?? "", { flags: [] }) === address);
  if (found.length !== 1) throw new Error("mail: expected one open recipient; use its session ID");
  return found[0][0];
}

function retry(row: Receipt, input: typeof Input.Type, request?: Request) {
  if (row.status === "abandoned") throw new Error("mail: abandoned Park request");
  if (!matchesInput(row.mail, row.address, input) || (request && row.condition !== request.condition))
    throw new Error("mail: this origin already has a different letter");
  return row.mail;
}

function legacy(letter: Letter): Letter {
  return letter.parked ? letter : { ...letter, hostMessageID: letter.mail.id };
}

export function saved(db: Database, row: Receipt) {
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
  readonly host: string;
  readonly db: Database;

  constructor(host: string, file: string) {
    this.host = realpathSync(host);
    const selected = statSync(this.host);
    const store = statSync(file, { throwIfNoEntry: false });
    if (store && store.dev === selected.dev && store.ino === selected.ino)
      throw new Error("mail: separate store required");
    if (!store && file !== ":memory:") closeSync(openSync(file, "a", 0o600));
    this.db = new Database(file, { create: true });
    this.db.exec(schema);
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

  send(call: Call, input: typeof Input.Type) {
    if (!call.messageID || !call.id) throw new Error("mail: missing sender call");
    return this.save(call.sessionID, origin(call), decode(input));
  }

  request(request: Request, input: Pick<Mail, "to" | "subject" | "body">) {
    if (!request.condition.trim() || request.condition.length > 3000 || !Number.isSafeInteger(request.at))
      throw new Error("mail: invalid Park generation");
    const { to, subject, body } = input;
    return this.save(
      request.sessionID,
      JSON.stringify([request.sessionID, request.at]),
      decode({ to, subject, body, kind: "info" }),
      request,
    );
  }

  issued(id: string, generation: number, condition: string) {
    const row = this.find(id);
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
      const row = this.find(id);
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

  private requests(db: Database, to: string) {
    return this.db
      .query<Row, [string, string]>(
        "SELECT * FROM receipt WHERE host=? AND recipient=? AND route='request' AND status='pending'",
      )
      .all(this.host, to)
      .filter((row) => saved(db, unpack(row))).length;
  }

  private capacity(db: Database, to: string, route: Route) {
    const { count } = this.db
      .query<{ count: number }, [string, string]>(
        `SELECT count(*) AS count FROM receipt WHERE host=? AND recipient=? AND status NOT IN ('delivered','abandoned')
          AND NOT (route='request' AND status='pending')`,
      )
      .get(this.host, to)!;
    const reserved = route === "request" || route === "completion";
    if (count + this.requests(db, to) >= capacity - (reserved ? 0 : control))
      throw new Error("mail: inbox full; not received");
  }

  private save(from: string, key: string, input: typeof Input.Type, request?: Request) {
    const result = this.atomic((db) => {
      const { roots, hidden } = screen(db);
      const existing = this.db
        .query<Row, [string, string]>("SELECT * FROM receipt WHERE host=? AND origin=?")
        .get(this.host, key);
      if (hidden.has(from)) throw new Error("mail: unavailable session");
      if (existing) {
        const row = unpack(existing);
        if (hidden.has(row.mail.to)) throw new Error("mail: unavailable session");
        return retry(row, input, request);
      }
      const to = destination(input.to, roots);
      if (from === to || !roots.has(from) || !roots.has(to)) throw new Error("mail: two open roots required");
      const caller = root(db, from);
      const target = root(db, to);
      if (!located(target)) throw new Error("mail: target location unavailable");
      const mail: Mail = {
        ...input,
        source,
        id: SessionMessage.ID.create(),
        from,
        sender: caller.name,
        to,
        recipient: target.name,
        sent: Date.now(),
      };
      const route: Routing | Error = request
        ? { route: "request", at: request.at, condition: request.condition }
        : classify(input.replyTo ? this.view(db, from) : undefined, mail, target.metadata);
      if (route instanceof Error) return route;
      if (route.route === "completion" && !this.issued(mail.replyTo!, route.at, route.condition))
        throw new Error("mail: request does not match this Park generation");
      this.capacity(db, to, route.route);
      this.db.run(
        `INSERT INTO receipt (host,id,origin,sender,recipient,address,directory,mail,route,generation,condition)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          this.host,
          mail.id,
          key,
          from,
          to,
          input.to,
          caller.directory,
          JSON.stringify(mail),
          route.route,
          route.at ?? null,
          route.condition ?? null,
        ],
      );
      return mail;
    });
    if (result instanceof Error) throw result;
    return result;
  }

  find(id: string) {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM receipt WHERE host=? AND id=?").get(this.host, id);
    return row && unpack(row);
  }

  active(id: string, db?: Database) {
    const row = this.db
      .query<{ route: Route }, [string, string]>(`SELECT route FROM receipt
      WHERE host=? AND recipient=? AND status='pending' AND route<>'info' ORDER BY route='request' LIMIT 1`)
      .get(this.host, id);
    if (!row || row.route !== "request") return !!row;
    return (db ? this.requests(db, id) : opened(this.host, (host) => this.requests(host, id))) > 0;
  }

  ready(id: string) {
    if (
      this.db
        .query(`SELECT 1 FROM receipt WHERE host=? AND recipient=? AND
      (status IN ('step','waking','queued') OR (status='pending' AND route NOT IN ('request','completion'))
       OR unseen=1) LIMIT 1`)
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
      WHERE host=? AND recipient>? AND (${active})
      ORDER BY recipient LIMIT ${page}`)
      .all(this.host, after)
      .map(({ recipient }) => recipient);
    const afterID = roots.length === page ? roots.at(-1)! : "";
    if (!roots.length) return { roots, after: afterID };
    const eligible = opened(this.host, (db) => {
      const live = screen(db).roots;
      return roots.filter((id) => this.outstanding(id) || (live.has(id) && this.active(id, db)));
    });
    return { roots: eligible, after: afterID };
  }

  outstanding(id: string) {
    return !!this.db
      .query(`SELECT 1 FROM receipt WHERE host=? AND recipient=? AND status IN ('step','waking','queued') LIMIT 1`)
      .get(this.host, id);
  }

  incoming(id: string, since: number) {
    return this.db
      .query<Row, [string, string, number]>(`SELECT * FROM receipt WHERE host=? AND recipient=?
      AND (status IN ('pending','step','waking','queued') OR late=1 OR (status='delivered' AND (hostSeq>? OR unseen=1))) ORDER BY seq`)
      .all(this.host, id, since)
      .map(unpack);
  }

  reconcile(db: Database, rows: Receipt[], outcome?: Outcome, persist = true) {
    let changed = false;
    const candidates = rows.filter((row) => row.status !== "abandoned" && (row.status !== "ambiguous" || row.late));
    const evidence = observe(db, candidates);
    for (const row of candidates) {
      const found = evidence.get(row);
      if (
        row.late &&
        found?.state === "queued" &&
        this.db
          .query(`SELECT 1 FROM receipt WHERE host=? AND recipient=? AND status IN ('waking','queued')`)
          .get(this.host, row.mail.to)
      )
        continue;
      if (!reconcile(db, row, found, outcome)) continue;
      changed = true;
      if (!persist) continue;
      this.db.run(
        `UPDATE receipt SET status=?,hostID=?,hostSeq=?,delivered=?,repeat=?,repeatID=?,unseen=?,late=?,claimant=NULL WHERE seq=?`,
        [row.status, row.hostID, row.hostSeq, row.delivered, row.repeat, row.repeatID, row.unseen, row.late, row.seq],
      );
    }
    return changed;
  }

  recover(id: string, outcome: Outcome, step = false) {
    if (
      !step &&
      !this.outstanding(id) &&
      !this.db.query("SELECT 1 FROM receipt WHERE host=? AND recipient=? AND late=1").get(this.host, id)
    )
      return;
    this.atomic((db) => {
      const last = "SELECT coalesce(max(seq),-1) AS seq FROM session_message WHERE session_id=? AND type='assistant'";
      const since = step ? db.query<{ seq: number }, [string]>(last).get(id)!.seq : Number.MAX_SAFE_INTEGER;
      const rows = this.incoming(id, since).filter((row) => row.status !== "pending");
      this.reconcile(db, rows, outcome);
    });
  }

  ledger(id: string) {
    const { snapshot, changed } = this.transaction((db) => this.read(db, id, false)).deferred();
    if (!changed) return snapshot;
    this.db.run("PRAGMA busy_timeout = 0");
    try {
      return this.atomic((db) => this.view(db, id));
    } catch (error) {
      if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") return snapshot;
      throw error;
    } finally {
      this.db.run(timeout);
    }
  }

  view(db: Database, id: string): Ledger {
    return this.read(db, id, true).snapshot;
  }

  private read(db: Database, id: string, persist: boolean) {
    const rows = this.db
      .query<Row, [string, string]>("SELECT * FROM receipt WHERE host=?1 AND (sender=?2 OR recipient=?2) ORDER BY seq")
      .all(this.host, id)
      .map(unpack);
    const { hidden, roots } = screen(db);
    if (hidden.has(id)) throw new Error("mail: unavailable session");
    const changed = this.reconcile(
      db,
      rows.filter((row) => row.status !== "pending"),
      undefined,
      persist,
    );
    const ids = new Set(rows.map(({ mail }) => mail.id));
    const old = history(id, db);
    const received = old.received.filter(({ mail }) => !hidden.has(mail.from) && !ids.has(mail.id)).map(legacy);
    const sent = old.sent.filter(({ mail }) => !hidden.has(mail.to) && !ids.has(mail.id)).map(legacy);
    for (const row of rows) {
      const { mail } = row;
      if (hidden.has(mail.from) || hidden.has(mail.to)) continue;
      if (row.status === "abandoned" || (row.route === "request" && row.status === "pending" && !saved(db, row)))
        continue;
      const delivered = row.status === "delivered";
      (mail.from === id ? sent : received).push({
        mail,
        status: row.status,
        parked: !delivered,
        ...(delivered && { hostMessageID: row.hostID!, delivered: row.delivered! }),
      });
    }
    const peers = new Set([...received.map(({ mail }) => mail.from), ...sent.map(({ mail }) => mail.to)]);
    const unreachable = [...peers].filter((peer) => !roots.has(peer));
    return { snapshot: { received, sent, unreachable }, changed };
  }
}
