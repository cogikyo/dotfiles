import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { Stored } from "../../done/outcome.ts";
import type { Question } from "../../question/ledger.ts";
import { hasRunner } from "../../question/rpc.ts";
import { humanInput } from "../hold.ts";
import { namespace } from "../snooze/key.ts";

export type Result = { at: number; value: number | null };
type Fact =
  | { kind: "star"; value: number | null }
  | { kind: "user" | "stop" | "waiver" }
  | { kind: "plan"; call: string; go: string }
  | {
      kind: "work";
      propose?: boolean;
      withdraw?: boolean;
      change?: string;
      repair?: boolean;
      end?: boolean;
      ended?: boolean;
    }
  | { kind: "done"; call: string; message: string; recommend?: string; auto: boolean }
  | {
      kind: "notice";
      call: string;
      form: string;
      state: string;
      said?: string;
      pinned: boolean;
      go?: string;
      retro: boolean;
    };
type Row = { id: string; seq: number; at: number; data: string };
type Event = Fact & { at: number };
type Tool = {
  name: string;
  id: string;
  time?: { created?: number };
  state: {
    status: string;
    input: {
      propose?: string;
      change?: string;
      said?: string;
      withdraw?: boolean;
      repair?: number[];
      end?: boolean;
      recommend?: string;
    };
    content?: { text?: string }[];
    metadata?: Metadata;
  };
  native?: { metadata?: Metadata };
};
type Metadata = { handoff?: string; workflow?: { base: number } };

const calls = `
  SELECT m.id, m.seq, m.time_created AS at, p.ordinal, p.data
  FROM session_message m CROSS JOIN session_part p ON p.message_id=m.id AND p.session_id=?1
  WHERE m.session_id=?1 AND m.seq>?2 AND m.seq<=?4 AND m.time_created>=?3 AND m.type='assistant'
    AND p.type='tool' AND p.data->>'$.name' IN ('workflow','done')
  UNION ALL
  SELECT m.id, m.seq, m.time_created, p.key, p.value
  FROM session_message m, json_each(m.data,'$.content') p
  WHERE m.session_id=?1 AND m.seq>?2 AND m.seq<=?4 AND m.time_created>=?3 AND m.type='assistant'
    AND p.value->>'$.type'='tool' AND p.value->>'$.name' IN ('workflow','done')
  ORDER BY 2,4`;

const inputs = (table: string, column: "data" | "payload", seq: string) => `
  SELECT id, ${seq} AS seq, time_created AS at, iif(type='user',NULL,${column}) AS data
  FROM ${table} WHERE session_id=?1 AND ${seq}>?2 AND ${seq}<=?4 AND time_created>=?3 AND (
    (${humanInput(column, "lab")}) OR (type='synthetic' AND
      (${column}->>'$.metadata.source' IN ('workflow','done') OR ${column}->>'$.metadata.intake'='workflow')))`;

const notices = `${inputs("session_message", "data", "seq")} UNION ALL ${inputs("session_inbox", "payload", "enqueued_seq")} ORDER BY 2`;
const digest = (value: string) => Bun.hash(value).toString(16);
const closing = new Set(["closed", "archived", "research"]);
const offers = new Set([...closing, "cleanup"]);

function progress(input: Tool["state"]["input"], text: string): Fact | undefined {
  if (!input.propose && !input.withdraw && !input.change && !input.repair?.length && !input.end) return;
  return {
    kind: "work",
    propose: !!input.propose,
    withdraw: input.withdraw,
    change: input.change ? input.said : undefined,
    repair: !!input.repair?.length,
    end: input.end,
    ended: text.startsWith("Ended rev "),
  };
}

function finished(id: string, message: string, recommend: string | undefined, text: string): Fact {
  return {
    kind: "done",
    call: id,
    message,
    recommend: recommend && offers.has(recommend) ? recommend : undefined,
    auto: text.startsWith("Cleanup confirmed"),
  };
}

function tool({ name, id, state, native }: Tool, message: string): Fact | undefined {
  if (state.status !== "completed") return;
  const { input } = state;
  const metadata = { ...native?.metadata, ...state.metadata };
  const text = state.content?.[0]?.text ?? "";
  if (name === "done") return metadata.handoff === "done" ? finished(id, message, input.recommend, text) : undefined;
  if (metadata.handoff !== "workflow" || !input.propose) return progress(input, text);
  if (metadata.workflow?.base !== 0) return { kind: "work", propose: true };
  const go = Array.from(text.matchAll(/^Step \d+ (.+): starts as Go\.$/gmu), (match) => match[1]);
  return { kind: "plan", call: id, go: digest(go.join("; ") || "nothing") };
}

function notice(data: string): Fact | undefined {
  const { text, metadata: m } = JSON.parse(data);
  if (m.intake === "workflow") {
    if (m.subject?.startsWith("Cullyn stopped the workflow")) return { kind: "stop" };
    if (/^- (?:skips |ends this Focus plan with |ends the plan without )/mu.test(m.body?.split("\n\n")[0]))
      return { kind: "waiver" };
    return;
  }
  if (!m.callID) return;
  const selected = /\nThe user set to Go: (.+)\. Publish runs those/u.exec(text);
  const snooze = /\n(?:Project snoozing\.|Go choices recorded\. Publish must ask again after Project Snooze)/u.test(
    text,
  );
  return {
    kind: "notice",
    call: m.callID,
    form: m.formID,
    state: m.state,
    said: m.said,
    pinned: /\nThe user pinned .*Keep those picks unless/u.test(text),
    go: snooze ? undefined : digest(selected?.[1] ?? "nothing"),
    retro: m.source === "done" && text.includes("Retro "),
  };
}

function answer(q: Question): Fact | undefined {
  if (q.reraises != null || q.check || q.read || q.unpark || hasRunner(q)) return;
  if (q.state !== "answered" || q.settled?.by !== "user") return;
  const rec = q.options.filter((item) => item.recommended);
  if (!rec.length || rec.length === q.options.length) return;
  return { kind: "star", value: score(q, rec) };
}

function score(q: Question, rec: Question["options"]) {
  const { choices = [], images, text, via } = q.settled!;
  const labels = new Set(q.options.map(({ label }) => label));
  const extra = !!images?.length || text !== undefined;
  if (
    (via !== "tui" && via !== "phone") ||
    labels.size !== q.options.length ||
    (!q.multiple && Math.max(rec.length, choices.length) > 1) ||
    q.options.filter(({ label }) => choices.includes(label)).length !== choices.length ||
    (!extra && !choices.length)
  )
    return null;
  return Number(!extra && rec.length === choices.length && rec.every(({ label }) => choices.includes(label)));
}

export function recorder(source: Database, table: Database, from: number) {
  const insert = table.query("INSERT OR IGNORE INTO facts (session,id,seq,at,data) VALUES (?1,?2,?3,?4,?5)");
  const read = source.query<Row, [string, number, number, number]>(calls);
  const inbox = source.query<Row, [string, number, number, number]>(notices);
  const next = source.query<{ seq: number }, [string, number]>(
    "SELECT seq FROM session_message WHERE session_id=?1 AND type='assistant' AND seq>?2 ORDER BY seq LIMIT 1 OFFSET 500",
  );
  const latest = source.query<{ seq: number }, [string]>(
    "SELECT seq FROM session_message WHERE session_id=?1 AND type='assistant' ORDER BY seq DESC LIMIT 1",
  );
  const advance = table.query("UPDATE roots SET seq=?2, cursor=?3 WHERE id=?1");
  return {
    card(q: Question) {
      const fact = answer(q);
      if (fact && q.settled && q.settled.at >= from) insert.run(q.root, q.id, 0, q.settled.at, JSON.stringify(fact));
    },
    record(id: string, seq: number, after: number, fill: boolean) {
      const more = fill ? next.get(id, after) : null;
      const until = more ? more.seq - 1 : Number.MAX_SAFE_INTEGER;
      for (const row of read.all(id, after, from, until)) {
        const part: Tool = JSON.parse(row.data);
        const fact = tool(part, row.id);
        if (!fact) continue;
        insert.run(id, `tool/${part.id}`, row.seq, part.time?.created ?? row.at, JSON.stringify(fact));
      }
      for (const row of inbox.all(id, after, from, until)) {
        const fact: Fact | undefined = row.data ? notice(row.data) : { kind: "user" };
        if (!fact) continue;
        insert.run(id, fact.kind === "notice" ? `notice/${fact.call}` : row.id, row.seq, row.at, JSON.stringify(fact));
      }
      if (more) {
        advance.run(id, null, until);
        return until;
      }
      const last = latest.get(id);
      advance.run(id, seq, last ? last.seq - 1 : seq);
    },
  };
}

export function outcome(db: Database, root: string, message: string, call: string) {
  const key = `${namespace("done")}outcome/${root}/${message}/${call}`;
  const row = db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?").get(key);
  if (!row) return;
  const saved = JSON.parse(row.value);
  return Schema.is(Stored)(saved) ? saved : ("failed" as const);
}

export function outcomes(source: Database, table: Database) {
  const pending = table.query<{ session: string; message: string; call: string }, []>(
    `SELECT session, data->>'$.message' AS message, data->>'$.call' AS call FROM facts f
     WHERE data->>'$.kind'='done' AND NOT EXISTS (
       SELECT 1 FROM facts WHERE session=f.session AND id='notice/'||(f.data->>'$.call'))`,
  );
  const save = table.query("INSERT INTO facts (session,id,seq,at,data) VALUES (?1,?2,0,?3,?4)");
  for (const { session, message, call } of pending.all()) {
    const found = outcome(source, session, message, call);
    if (found && found !== "failed")
      save.run(
        session,
        `notice/${call}`,
        found.at,
        JSON.stringify({ kind: "notice", call, state: found.state, form: found.formID }),
      );
  }
}

type Notice = Extract<Event, { kind: "notice" }>;
type Plan = Extract<Event, { kind: "plan" }>;
type Work = Extract<Event, { kind: "work" }>;
const ignored = new Set(["interrupted", "withdrawn", "blocked"]);
const decided = new Set(["approved", "revise", "recheck", "delayed", "dismissed"]);

function plans(events: Event[], notes: Map<string, Notice>) {
  const workflow: Result[] = [];
  const repair: Result[] = [];
  const edits = new Set(events.flatMap((e) => (e.kind === "work" && e.change ? [e.change] : [])));
  let starts = 0;
  let rounds = false;
  let waived = false;
  let first = true;
  let pending: Plan | undefined;
  let typed: number | undefined;
  let end: Work | undefined;
  function settle(next?: Plan | Work) {
    if (pending) {
      if (!typed && next?.kind === "work" && next.withdraw) first = true;
      else if (typed && (next?.kind === "plan" || next?.propose)) workflow.push({ at: typed, value: 0 });
      else workflow.push({ at: pending.at, value: null });
      pending = undefined;
      typed = undefined;
    }
    if (!end) return;
    repair.push({ at: end.at, value: !waived && starts === 1 && end.ended ? Number(rounds) : null });
    first = true;
    starts = 0;
    rounds = waived = false;
    end = undefined;
  }
  function offer(plan: Plan) {
    const note = notes.get(plan.call);
    if (note?.state === "approved") starts++;
    if (!first || (note && ignored.has(note.state))) return;
    first = false;
    if (!note) {
      pending = plan;
      return;
    }
    const changed = note.said ? edits.has(note.said) : note.pinned || (note.go !== undefined && plan.go !== note.go);
    workflow.push({
      at: note.at,
      value: decided.has(note.state) ? Number(note.state === "approved" && !changed) : null,
    });
  }
  for (const e of events) {
    if (e.kind === "user" && pending) typed ??= e.at;
    if (e.kind === "waiver") waived = true;
    if (e.kind === "stop") {
      end = { kind: "work", at: e.at };
      settle();
    }
    if (e.kind !== "plan" && e.kind !== "work") continue;
    settle(e);
    if (e.kind === "plan") offer(e);
    else {
      if (e.repair) rounds = true;
      if (e.end) end = e;
    }
  }
  settle();
  return { workflow, repair };
}

function decision(at: number, recommend: string, pick?: Notice): Result {
  if (!pick) return { at, value: null };
  return { at: pick.at, value: Number(!pick.retro && pick.state === recommend) };
}

function closes(events: Event[], notes: Map<string, Notice>) {
  const done: Result[] = [];
  let first = true;
  let cleanup: { at: number; offer: number; form: string } | undefined;
  let accepted: { at: number; offer: number } | undefined;
  for (const e of events) {
    if (e.kind !== "done") continue;
    const note = notes.get(e.call);
    const pick = note?.state === "withdrawn" ? undefined : note;
    if (e.recommend && !e.auto) {
      if (first) done.push(decision(e.at, e.recommend, pick));
      first = false;
    }
    if (!pick) continue;
    if (pick.state === "cleanup") cleanup = { at: pick.at, offer: e.at, form: pick.form };
    if (closing.has(pick.state)) {
      first = true;
      accepted ??= e.auto && cleanup?.form === pick.form ? cleanup : { at: pick.at, offer: e.at };
    }
  }
  return { done, accepted };
}

export function history(table: Database, id: string) {
  const rows = table.query<Row, [string]>("SELECT at,data FROM facts WHERE session=? ORDER BY seq,rowid").all(id);
  const events: Event[] = rows.map(({ at, data }) => Object.assign(JSON.parse(data), { at }));
  const notes = new Map(events.flatMap((e) => (e.kind === "notice" ? [[e.call, e] as const] : [])));
  const star = events.filter((e) => e.kind === "star");
  return { star, ...closes(events, notes), ...plans(events, notes) };
}
