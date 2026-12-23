import { Database, SQLiteError } from "bun:sqlite";
import { closeSync, openSync, realpathSync, statSync } from "node:fs";
import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";
import { screen } from "../sessions/inventory.ts";
import { parked, proofName, waitName } from "../sessions/park.ts";
import { active as assigned, standsBy } from "../sessions/roles.ts";
import { retag, tag } from "../sessions/tags.ts";
import { classify, Input, matchesInput, Notice, type Route, type Routing } from "./letter.ts";
import { flat, type Ledger, type Letter, type Mail, plain, read, source, Status } from "./mail.ts";
import { bounded, exists, history, historyLimit, opened, rollbackReplies } from "./store.ts";
import { caps, type Load, type Refusal } from "./rpc.ts";
import { bodyHash, late, observe, reconcile, restore } from "./transcript.ts";
import { audit, capture, previous, windowed } from "./archive.ts";

const settling = `status IN ('step','waking','queued') OR late=${late.sweep} OR
  (status='delivered' AND unseen=1 AND repeat IS NOT NULL AND repeatID IS NULL)`;
const wakeable = `status='pending' AND route <> 'info' AND (route <> 'notice' OR json_type(mail,'$.automation.work')='true')`;
const active = `${settling} OR (${wakeable})`;
const patience = 600_000;
const timeout = "PRAGMA busy_timeout = 2000";
const schema = `
  ${timeout};
  CREATE TABLE IF NOT EXISTS receipt (
    seq INTEGER PRIMARY KEY, host TEXT NOT NULL, id TEXT NOT NULL, origin TEXT NOT NULL,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, address TEXT NOT NULL, directory TEXT NOT NULL,
    mail TEXT NOT NULL, route TEXT NOT NULL, generation INTEGER, condition TEXT,bodyHash TEXT, owed INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', mode TEXT, attempt TEXT, floor INTEGER NOT NULL DEFAULT -1,
    hostID TEXT, hostSeq INTEGER, delivered INTEGER, repeat TEXT, repeatID TEXT,note TEXT,
    claimant INTEGER, started TEXT, late INTEGER NOT NULL DEFAULT 0, unseen INTEGER NOT NULL DEFAULT 0,
    UNIQUE(host, id), UNIQUE(host, origin), UNIQUE(host, hostID), UNIQUE(host, repeatID)
  );
  CREATE INDEX IF NOT EXISTS inbound ON receipt(host, recipient, status, hostSeq);
  CREATE INDEX IF NOT EXISTS outbound ON receipt(host, sender);
  CREATE INDEX IF NOT EXISTS recent_in ON receipt(host,recipient,seq);
  CREATE INDEX IF NOT EXISTS pending_out ON receipt(host,sender) WHERE status NOT IN ('delivered','abandoned');
  CREATE INDEX IF NOT EXISTS peers ON receipt(host,sender,recipient) WHERE status<>'abandoned';
  CREATE INDEX IF NOT EXISTS open_in ON receipt(host,recipient) WHERE owed=1 OR unseen=1;
  CREATE INDEX IF NOT EXISTS open_out ON receipt(host,sender) WHERE owed=1 OR unseen=1;
  CREATE INDEX IF NOT EXISTS attempts ON receipt(host,attempt) WHERE attempt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS repeats ON receipt(host,repeat) WHERE repeat IS NOT NULL;
  CREATE TABLE IF NOT EXISTS audit(host TEXT NOT NULL,root TEXT NOT NULL,through INTEGER NOT NULL,PRIMARY KEY(host,root));
  CREATE TABLE IF NOT EXISTS cutover(host TEXT NOT NULL,root TEXT NOT NULL,through INTEGER NOT NULL,carried TEXT NOT NULL,PRIMARY KEY(host,root));
  CREATE TABLE IF NOT EXISTS trail(host TEXT NOT NULL,root TEXT NOT NULL,through INTEGER NOT NULL,carried TEXT NOT NULL,PRIMARY KEY(host,root));
  CREATE INDEX IF NOT EXISTS pending_sender ON receipt(host,sender,recipient) WHERE status='pending';
  CREATE INDEX IF NOT EXISTS active ON receipt(host, recipient) WHERE ${active};
  CREATE INDEX IF NOT EXISTS unseen ON receipt(host, recipient) WHERE unseen=1;
  CREATE INDEX IF NOT EXISTS late ON receipt(host, recipient) WHERE late>0;
  CREATE INDEX IF NOT EXISTS unread ON receipt(host, recipient) WHERE status NOT IN ('delivered','abandoned');
  CREATE INDEX IF NOT EXISTS replies ON receipt(host, sender, recipient, json_extract(mail,'$.replyTo'));
  CREATE UNIQUE INDEX IF NOT EXISTS wake ON receipt(host, recipient) WHERE status IN ('waking','queued');
  CREATE TABLE IF NOT EXISTS triage (snapshot TEXT PRIMARY KEY, started INTEGER NOT NULL, running INTEGER NOT NULL,
    host TEXT NOT NULL, recipient TEXT NOT NULL, warning TEXT,stamp TEXT,links TEXT);
  CREATE INDEX IF NOT EXISTS window ON triage(started);
  CREATE INDEX IF NOT EXISTS snapshots ON triage(host,recipient);
  CREATE TABLE IF NOT EXISTS verdict (host TEXT NOT NULL, id TEXT NOT NULL, park INTEGER NOT NULL,
    started INTEGER NOT NULL, until INTEGER NOT NULL, decision TEXT, note TEXT, ms INTEGER, PRIMARY KEY(host,id,park));
`;

const decode = Schema.decodeUnknownSync(Input, { onExcessProperty: "error" });
const notice = Schema.decodeUnknownSync(Notice, { onExcessProperty: "error" });
const capacity = caps.unread;
const control = 8;
const page = 32;
type Call = { sessionID: string; messageID: string; id: string };
export type Request = { sessionID: string; at: number; condition: string };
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
  note: string | null;
  claimant: number | null;
  started: string | null;
  late: number;
  unseen: number;
};
export type Receipt = Omit<Row, "mail"> & { mail: Mail };
export type Outcome = (root: string, attempt: string) => "unpublished" | "in-flight" | "unknown";
export type Recovery = { inspect: boolean; sweep: boolean };

const unpack = (row: Row): Receipt => ({ ...row, mail: JSON.parse(row.mail) });
export const origin = (call: Call) => JSON.stringify([call.sessionID, call.messageID, call.id]);
export const exact = (row: Receipt) => row.route === "request" || row.route === "completion";
export const urgent = (row: Receipt) => !!row.mail.urgent && !exact(row);
export const overdue = ({ mail }: Receipt) => mail.sent <= Date.now() - patience;
export const collects = (id: string, title: string | null, metadata: Record<string, unknown>) =>
  metadata.park === undefined && standsBy(assigned({ id, title: title ?? undefined, metadata, time: {} }));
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

function destination(
  db: Database,
  input: typeof Input.Type,
  from: string,
  { roots, hidden }: ReturnType<typeof screen>,
) {
  const address = input.to;
  if (roots.has(address)) return address;
  if (!address.startsWith("ses_")) {
    const found = [...roots].filter(([, row]) => named(row.title) === address);
    if (found.length === 1) return found[0][0];
    const needle = address.toLowerCase();
    const close = found.length
      ? found
      : [...roots].filter(([, row]) => {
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
      const matches = [...roots].filter(([id, row]) => {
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
  throw new Error("mail: two open roots required");
}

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

  snapshot<T>(run: (db: Database) => T) {
    return this.transaction(run).deferred();
  }

  send(call: Call, input: typeof Input.Type) {
    if (!call.messageID || !call.id) throw new Error("mail: missing sender call");
    return this.save(call.sessionID, origin(call), decode(input));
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
      if (!screen(db).roots.has(sessionID)) throw new Error("mail_notice: unavailable owner");
      const target = root(db, sessionID);
      if (!located(target)) throw new Error("mail_notice: owner location unavailable");
      const key = JSON.stringify(["notice", id, messageID]);
      const prior = this.db
        .query<{ id: string }, [string, string]>("SELECT id FROM receipt WHERE host=? AND origin=?")
        .get(this.host, key);
      if (prior) return { receipt: prior.id, duplicate: true };
      this.capacity(db, sessionID, "notice");
      capture(this, db, sessionID);
      const mail: Mail = {
        subject,
        body,
        source,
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
    const reserved = route === "request" || route === "completion";
    if (count + old.count >= capacity - (reserved ? 0 : control)) throw new Error("mail: inbox full; not received");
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
      if (!roots.has(from)) throw new Error("mail: an open sending root is required");
      const to = destination(db, input, from, { roots, hidden });
      if (from === to) throw new Error("mail: a session cannot mail itself");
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
        : classify(input.replyTo ? this.correspondence(db, from, to, input.replyTo) : undefined, mail, target.metadata);
      if (route instanceof Error) return route;
      if (route.route === "completion" && !this.issued(mail.replyTo!, route.at, route.condition))
        throw new Error("mail: request does not match this Park generation");
      this.capacity(db, to, route.route);
      capture(this, db, from);
      capture(this, db, to);
      this.insert({ key, address: input.to, directory: caller.directory }, mail, route);
      return mail;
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
    const replies = sent ? [sent] : rollbackReplies(db, recipient, previous(this, db, recipient, true).cutover, id);
    return { received: [incoming], sent: replies, unreachable: [] };
  }

  active(id: string, db?: Database) {
    const row = this.db
      .query<{ route: Route }, [string, string]>(`SELECT route FROM receipt
      WHERE host=? AND recipient=? AND ${wakeable} ORDER BY route='request' LIMIT 1`)
      .get(this.host, id);
    if (!row || row.route !== "request") return !!row;
    return (db ? this.requests(db, id) : opened(this.host, (host) => this.requests(host, id))) > 0;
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

  due(id?: string) {
    const holders = this.db
      .query<{ recipient: string; aged: number; parks: string }, (string | number)[]>(`
        SELECT recipient, max(mail ->> '$.sent'<=?) AS aged, json_group_array(park) FILTER (WHERE park IS NOT NULL) AS parks
        FROM receipt INDEXED BY unread
        LEFT JOIN verdict ON verdict.host=receipt.host AND verdict.id=receipt.id AND decision='wake'
        WHERE receipt.host=? AND status NOT IN ('delivered','abandoned')
          AND status='pending' AND route='info' ${id ? "AND recipient=?" : ""}
        GROUP BY recipient HAVING aged OR parks<>'[]'`)
      .all(Date.now() - patience, this.host, ...(id ? [id] : []));
    if (!holders.length) return [];
    const found = new Map(holders.map(({ recipient, aged, parks }) => [recipient, { aged, parks: JSON.parse(parks) }]));
    return opened(this.host, (db) =>
      db
        .query<{ id: string; title: string | null; metadata: string | null }, [string]>(`
          SELECT id, title, metadata FROM session_v2
          WHERE id IN (SELECT value FROM json_each(?)) AND parent_id IS NULL AND time_archived IS NULL`)
        .all(JSON.stringify([...found.keys()]))
        .filter((row) => {
          const { aged, parks } = found.get(row.id)!;
          const metadata = JSON.parse(row.metadata ?? "{}");
          return parks.includes(parked(metadata)?.at) || (aged && collects(row.id, row.title, metadata));
        })
        .map((row) => row.id),
    );
  }

  targets(after = "") {
    const standing = after === "" ? this.due() : [];
    const roots = this.db
      .query<{ recipient: string }, [string, string]>(`SELECT DISTINCT recipient FROM receipt
      WHERE host=? AND recipient>? AND (${active})
      ORDER BY recipient LIMIT ${page}`)
      .all(this.host, after)
      .map(({ recipient }) => recipient);
    const afterID = roots.length === page ? roots.at(-1)! : "";
    if (!roots.length) return { roots: standing, after: afterID };
    const eligible = opened(this.host, (db) => {
      const live = screen(db).roots;
      return roots.filter((id) => (this.outstanding(id) && exists(db, id)) || (live.has(id) && this.active(id, db)));
    });
    return { roots: [...new Set([...eligible, ...standing])], after: afterID };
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
      `UPDATE receipt SET route=iif(json_extract(mail,'$.urgent'),'urgent','info'),generation=NULL,condition=NULL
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

  unread(db: Database, id: string, hidden: ReadonlySet<string>, mode: "snapshot" | "preview" = "snapshot") {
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
    return rows.flatMap((row) => {
      if (hidden.has(row.mail.from) || (row.route === "request" && row.status === "pending" && !saved(db, row)))
        return [];
      return [letter(row)!];
    });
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
      const advanced = this.atomic((db) => previous(this, db, id, true).changed);
      if (audit(this, id) || advanced || !this.backlog.has(id)) changed = true;
    }
    return changed;
  }

  ledger(id: string) {
    const { snapshot, changed } = this.snapshot((db) => this.read(db, id, false));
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

  view(db: Database, id: string, handoff?: string): Ledger {
    return this.read(db, id, true, handoff).snapshot;
  }

  private read(db: Database, id: string, persist: boolean, handoff?: string) {
    const { hidden, roots } = screen(db);
    if (hidden.has(id)) throw new Error("mail: unavailable session");
    const { cutover, changed: advanced } = previous(this, db, id, persist);
    const old = history(id, db, cutover, handoff);
    const rows = windowed(this, id, old, handoff)
      .map(unpack)
      .filter(({ mail }) => roots.has(mail.to) || exists(db, mail.to));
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
      if (row.status === "abandoned" || (row.route === "request" && row.status === "pending" && !saved(db, row)))
        continue;
      (mail.to === id ? received : sent).push(letter(row)!);
    }
    const peers = new Set([...received.map(({ mail }) => mail.from), ...sent.map(({ mail }) => mail.to)]);
    const unreachable = [...peers].filter((peer) => !roots.has(peer));
    return { snapshot: { received, sent, unreachable }, changed: changed || advanced };
  }
}
