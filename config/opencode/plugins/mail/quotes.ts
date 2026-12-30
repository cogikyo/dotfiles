import type { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import type { Space } from "../commons/policy.ts";
import { personal, workplace } from "../guard/policy.ts";
import type { Question } from "../question/ledger.ts";
import { humanInput, reply } from "../sessions/hold.ts";
import { namespace } from "../sessions/snooze/key.ts";
import { tag } from "../sessions/tags.ts";
import { flat } from "./mail.ts";

type Place = { directory: string; worktree: string; vcs: string | null };
type Session = Place & { title: string | null; parent: string | null; launched: number };
type Reference = { rowid: number; session: string; at: number };
type Card = Reference & { call: string };
type Message = Reference & { seq: number };
type Source = { id: string; session: string; at: number; seq: number; words: string[]; since?: string };
type Audience = Space | { from: string; to: string };

const cards = `${namespace("question")}q/`;
const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
});
const normalize = (text: string) => flat(text.toLowerCase().replace(/[“”"‘’'`*_]/gu, ""));

function ordered(text: string, pieces: string[]) {
  let start = 0;
  for (const piece of pieces) {
    if (piece.replaceAll(" ", "").length > 5) {
      const at = text.indexOf(piece, start);
      if (at < 0) return false;
      start = at + piece.length;
      continue;
    }
    const word = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${RegExp.escape(piece)}(?![\\p{L}\\p{N}\\p{M}])`, "gu");
    word.lastIndex = start;
    if (!word.test(text)) return false;
    start = word.lastIndex;
  }
  return true;
}

const location = `
  SELECT s.directory,p.worktree,p.vcs,s.title,s.parent_id AS parent,s.metadata->>'$.origin' GLOB 'ses_*' AS launched
  FROM session_v2 s JOIN project p ON p.id=s.project_id
  WHERE s.id=? AND s.fork_session_id IS NULL AND s.workspace_id IS NULL AND json_type(s.metadata,'$.automation') IS NULL`;
const moved = `
  SELECT data->>'$.previous.location.directory' AS directory,p.worktree,p.vcs
  FROM session_message m INDEXED BY session_message_session_type_seq_idx
  LEFT JOIN project p ON p.id=m.data->>'$.previous.projectID'
  WHERE m.session_id=? AND m.type='location-switched' AND m.time_created>=?`;

function spaces(db: Database) {
  const places = new Map<string, Space | undefined>();
  const check = (cwd: string) =>
    places.getOrInsertComputed(cwd, () => {
      try {
        if (realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) return;
        if (workplace({ args: [], cwd })) return "work";
        if (personal(cwd)) return "personal";
      } catch {
        return undefined;
      }
    });
  const space = ({ directory, worktree, vcs }: Place) => {
    if (!directory || !worktree) return;
    const here = check(directory);
    if (here === "personal" && vcs !== "git") return;
    return here && here === check(worktree) ? here : undefined;
  };
  const sessions = new Map<string, Session | null>();
  const session = (id: string) => sessions.getOrInsertComputed(id, () => db.query<Session, [string]>(location).get(id));
  function visible(id: string): Space | undefined {
    const row = session(id);
    if (!row || tag(row.title ?? undefined)?.flags.includes("refusals")) return;
    const here = space(row);
    if (here && (!row.parent || visible(row.parent) === here)) return here;
  }
  function audience(target: Audience) {
    if (typeof target === "string") return target;
    const to = visible(target.to);
    return to && visible(target.from) === to ? to : undefined;
  }
  return { visible, session, space, audience };
}

const answer = `SELECT rowid,value->>'$.asker' AS session,value->>'$.settled.at' AS at,value->>'$.call.messageID' AS call
  FROM kv WHERE key=?`;
const message = `SELECT rowid,session_id AS session,time_created AS at,seq
  FROM session_message WHERE id=? AND type='user'`;
const opening = "SELECT seq FROM session_message WHERE session_id=? AND type='user' ORDER BY seq LIMIT 1";

function chosen(db: Database, id: string, { rowid, session, at, call }: Card) {
  const row = db
    .query<{ value: string; seq: number }, [number, string, string]>(`SELECT value,seq FROM kv
    JOIN session_message ON session_message.id=?2 AND session_id=?3 WHERE kv.rowid=?1`)
    .get(rowid, call, session);
  if (!row) return;
  const { id: key, state, settled }: Question = JSON.parse(row.value);
  if (key !== id || state !== "answered" || settled?.by !== "user") return;
  const words = [...(settled.choices ?? []), settled.text ?? ""].map(normalize);
  return { id, session, at, seq: row.seq, words };
}

function typed(db: Database, id: string, { session, at, seq, rowid }: Message, owner: Session) {
  if (owner.parent || (owner.launched && db.query<{ seq: number }, [string]>(opening).get(session)?.seq === seq))
    return;
  const row = db
    .query<{ text: string }, [number]>(`SELECT data->>'$.text' AS text FROM session_message
    WHERE rowid=? AND ${reply("lab")}`)
    .get(rowid);
  if (!row?.text || row.text.startsWith("Assignment from another session, not a message from Cullyn.")) return;
  return { id, session, at, seq, words: [normalize(row.text)] };
}

function sources(db: Database, ids: Set<string>, audience: Audience, until: number) {
  const scope = spaces(db);
  let space: Space | undefined;
  const found: Source[] = [];
  for (const id of ids) {
    if (performance.now() >= until) break;
    const card = id.startsWith("qst_");
    const ref = db.query<Card | Message, [string]>(card ? answer : message).get(card ? cards + id : id);
    if (!ref || !Number.isSafeInteger(ref.at)) continue;
    space ??= scope.audience(audience);
    if (!space) break;
    if (scope.visible(ref.session) !== space) continue;
    const previous = db.query<Place, [string, number]>(moved).all(ref.session, ref.at);
    if (previous.some((place) => scope.space(place) !== space)) continue;
    const source = "call" in ref ? chosen(db, id, ref) : typed(db, id, ref, scope.session(ref.session)!);
    if (source) found.push(source);
  }
  return { found, count: (source: Source) => updates(db, source, scope.session(source.session)!, until) };
}

const later = (column: "data" | "payload") => `
  SELECT time_created AS at,
    CASE WHEN ${humanInput(column, "lab")} AND json_type(${column},'$.metadata.parkMenu') IS NOT 'true' THEN id END AS message,
    CASE WHEN type='synthetic' AND instr(${column},'"question"')
      THEN ${column}->'$.metadata' END AS notice
  FROM ${column === "data" ? "session_message INDEXED BY session_message_session_type_seq_idx" : "session_inbox"}
  WHERE session_id=?1 AND time_created>?2 AND type IN ('user','synthetic') ${column === "data" ? "AND seq>?3" : ""}`;
const activity = `${later("data")} UNION ALL ${later("payload")}`;

function notice(metadata: string, at: number) {
  const item = JSON.parse(metadata);
  if (item.source === "question" && item.state === "answered" && item.by === "user")
    return { id: item.id, at: item.at ?? at };
}

function updates(db: Database, source: Source, session: Session, until: number) {
  type Row = { message: string | null; at: number; notice: string | null };
  const written = new Set<string>();
  let latest = "";
  let last = source.at;
  for (const row of db.query<Row, [string, number, number]>(activity).iterate(source.session, source.at, source.seq)) {
    if (performance.now() >= until) return;
    const update = row.notice
      ? notice(row.notice, row.at)
      : row.message && !session.parent
        ? { id: row.message, at: row.at }
        : undefined;
    if (!update || update.id === source.id || update.at <= source.at) continue;
    const { id, at } = update;
    written.add(id);
    if (at > last) {
      last = at;
      latest = id;
    }
  }
  return written.size
    ? ` He's written ${written.size} ${written.size === 1 ? "time" : "times"} there since, latest ${latest}.`
    : "";
}

function line(quote: string, { found: candidates, count }: ReturnType<typeof sources>) {
  const parts = quote
    .split(/…|\.\.\./u)
    .map((part) => ({ raw: part, piece: normalize(part) }))
    .filter(({ piece }) => piece);
  if (!parts.length) return;
  const pieces = parts.map(({ piece }) => piece);
  const found = candidates.find(({ words }) => words.some((word) => ordered(word, pieces)));
  if (!found) return;
  found.since ??= count(found);
  if (found.since === undefined) return;
  const first = flat(parts[0].raw);
  const lead = first.split(" ", 6).join(" ").slice(0, 60);
  const excerpt = lead === first && parts.length === 1 ? lead : `${lead}…`;
  const date = clock.format(found.at).replace(",", "");
  return `Checked: "${excerpt}" is Cullyn's, ${date} PT, ${found.id}.${found.since}`;
}

export function checkedQuotes(db: Database, text: string, audience: Audience): string[] {
  const ids = new Set(text.match(/\b(?:msg|qst)_[A-Za-z0-9]{8,60}\b/gu));
  if (!ids.size) return [];
  const quotes = [...text.matchAll(/“([^”]*)”|"([^"]*)"/gu)]
    .map(([, curly, plain]) => curly ?? plain)
    .filter((quote) => quote.length >= 12);
  if (!quotes.length) return [];
  const until = performance.now() + 10;
  const check = () => {
    const lines: string[] = [];
    const matches = sources(db, ids, audience, until);
    for (const quote of quotes) {
      const checked = line(quote, matches);
      if (performance.now() >= until) break;
      if (checked) lines.push(checked);
      if (lines.length === 3) break;
    }
    return lines;
  };
  try {
    return db.inTransaction ? check() : db.transaction(check).deferred();
  } catch {
    return [];
  }
}
