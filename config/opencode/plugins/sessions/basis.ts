import { Schema } from "effect";
import { open } from "../mail/mail.ts";
import { current, opened } from "../mail/store.ts";
import { Question } from "../question/ledger.ts";
import { hasRunner, Prose, QuestionID } from "../question/rpc.ts";
import type { Step } from "../workflow/parse.ts";
import { ready, type Flow } from "../workflow/state.ts";
import { reply } from "./hold.ts";
import { content } from "./query.ts";
import { namespace } from "./snooze/key.ts";
import type { build } from "./wake.ts";

export const Basis = Schema.Struct({
  remaining: Prose(500).annotate({
    description: "What remains and why none of it can proceed without this one result or agreed time.",
  }),
  step: Schema.optional(Schema.Int.annotate({ description: "With a running plan, its one blocked ready step." })),
  source: Schema.NonEmptyString.annotate({
    description:
      "In the waiting session: Cullyn’s msg_…, answered qst_…, or approved workflow proposal msg_…#index. For blocked also the direct peer mail ID. For wait, a fresh shell status check msg_…#index.",
  }),
  quote: Prose(500).annotate({
    description:
      "Exact words showing the prerequisite, agreed timing, approved check or job identity and running status. No secrets.",
  }),
});

export type Basis = typeof Basis.Type;

export type Prerequisite = {
  basis: Basis;
  wake: Awaited<ReturnType<typeof build>>["wake"];
  handoff?: string;
};

const said = `SELECT 1 FROM session_message m WHERE session_id=?1 AND id=?2 AND ${reply("lab")}
  AND instr(data ->> '$.text', ?3)
  AND (NOT EXISTS (SELECT 1 FROM session_v2 WHERE id=?1 AND metadata ->> '$.origin' GLOB 'ses_*')
    OR EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND seq<m.seq AND type IN ('user','idle')))`;

const answeredNotice = `SELECT data ->> '$.text' AS text FROM session_message
  WHERE session_id=?1 AND type='synthetic' AND data ->> '$.metadata.source'='question'
    AND data ->> '$.metadata.id'=?2 AND data ->> '$.metadata.state'='answered'
    AND data ->> '$.metadata.by'='user' AND data ->> '$.metadata.via' IN ('tui','phone')
  ORDER BY seq DESC LIMIT 1`;

const tool = `WITH part AS (
  SELECT seq, time_created, json_extract(${content("m")}, ?3) AS item FROM session_message m
  WHERE session_id=?1 AND id=?2 AND type='assistant'
) SELECT 1 FROM part WHERE item ->> '$.type'='tool' AND item ->> '$.executed' IS NOT 1
  AND item ->> '$.state.status'='completed'`;

const proposal = `${tool} AND item ->> '$.name'='workflow' AND item ->> '$.state.metadata.handoff'='workflow'
  AND item ->> '$.state.metadata.workflow.id'=?4 AND instr(item ->> '$.state.input.propose', ?5)
  AND EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND seq>part.seq AND type='synthetic'
    AND data ->> '$.metadata.source'='workflow' AND data ->> '$.metadata.state'='approved'
    AND data ->> '$.metadata.formID'=?4 AND data ->> '$.metadata.callID'=item ->> '$.id')`;

const status = `${tool} AND item ->> '$.name'='shell' AND item ->> '$.state.metadata.exit'=0
  AND item ->> '$.state.metadata.status'='completed' AND instr(item ->> '$.state.content[0].text', ?4)
  AND time_created >= ?5 AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND seq>part.seq
    AND type IN ('idle','user','location-switched','compaction','synthetic')
    AND (type!='synthetic' OR json_type(data,'$.metadata.instruction.paths') IS NOT 'array'))`;

const returned = `SELECT 1 FROM session_v2 child
  WHERE parent_id=?1 AND id IN (SELECT key FROM json_each(?2) WHERE value=?3)
    AND idle_outcome IS NOT NULL AND time_archived IS NULL AND json_type(metadata,'$.closed') IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM session_message m, json_each(${content("m")}) p, json_tree(p.value -> '$.state.input') mark
      WHERE m.session_id=?1 AND m.type='assistant' AND m.time_created>child.time_idle
        AND p.value ->> '$.type'='tool' AND p.value ->> '$.name'='workflow'
        AND p.value ->> '$.executed' IS NOT 1 AND p.value ->> '$.state.status'='completed'
        AND mark.path IN ('$.done','$.skip','$.repair') AND mark.value=?3)
  LIMIT 1`;

export function checkStep(flow: Flow, steps: Step[], { basis: { step }, wake }: Prerequisite) {
  const available = ready(flow, steps);
  if (steps.some(({ n, owner }) => available.includes(n) && owner.kind === "you"))
    throw new Error("session_park: resolve the ready user decision at its source. Do not ask about parking.");
  if (wake.kind === "wait" && steps.some(({ n, owner }) => available.includes(n) && owner.kind === "lane"))
    throw new Error("session_park: a job recheck cannot stand in for a ready lane. Check workflow status.");
  if (available.length !== 1 || step !== available[0])
    throw new Error(
      "session_park: check workflow status. Handle returned results and independent work first. Name only the one remaining ready step that cannot proceed.",
    );
}

function fromPeer(file: string, id: string, peer: string, { basis: { source, quote }, handoff }: Prerequisite) {
  const box = current(file);
  if (!box) throw new Error("session_park: mail receipts unavailable");
  if (open(box.ledger(id)).some(({ mail }) => mail.kind === "ask" && (mail.from !== id || mail.to !== peer)))
    throw new Error("session_park: handle competing requests or replies owed before waiting on one peer");
  if (handoff && source !== handoff) return false;
  const [from, to] = handoff ? [id, peer] : [peer, id];
  const letters = box.atomic((db) => box.correspondence(db, to, from, source).received);
  return letters.some(({ mail, parked }) => {
    if (parked || mail.automation || mail.id !== source || mail.from !== from || mail.to !== to) return false;
    if (!mail.completed) return mail.body.includes(quote);
    if (handoff) return false;
    throw new Error(
      "session_park: that letter only settles the earlier request, so nothing in it can start a new wait. If that peer already sent a separate promise, cite that letter. Otherwise don't offer Park or ask for new proof. Finish any independent work, then end the turn saying what you're waiting for. Mail still reaches an idle session.",
    );
  });
}

function exactAnswer(file: string, id: string, source: string, quote: string) {
  const notice = opened(file, (db) => db.query<{ text: string }, [string, string]>(answeredNotice).get(id, source));
  const lines = notice?.text.split("\n");
  return lines?.length === 2 && (lines[1] === `Answer: ${quote}` || lines[1] === `Choice: ${quote}`);
}

function answered(file: string, id: string, { source, quote }: Basis) {
  if (!Schema.is(QuestionID)(source)) return false;
  const row = opened(file, (db) =>
    db
      .query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?")
      .get(`${namespace("question")}q/${source}`),
  );
  if (!row) return exactAnswer(file, id, source, quote);
  const card: unknown = JSON.parse(row.value);
  if (
    !Schema.is(Question)(card) ||
    card.root !== id ||
    card.id !== source ||
    card.state !== "answered" ||
    hasRunner(card)
  )
    return false;
  const answer = card.settled;
  if (answer?.by !== "user") return false;
  return (
    answer.text?.includes(quote) ||
    card.options.some(
      ({ label, description }) =>
        answer.choices?.includes(label) && (label.includes(quote) || description?.includes(quote)),
    )
  );
}

export const jobProof =
  "session_park: give basis quoting a successful shell check from this turn showing the external job is still running. On agy use mcp_opencode_shell, not run_command. Jobs that notify you need no wait.";

export function substantiate(file: string, id: string, check: Prerequisite, flow?: Flow) {
  const { wake, basis } = check;
  const { source, quote, step } = basis;
  if (step !== undefined) {
    if (!flow) throw new Error("session_park: there is no running plan for that step");
    if (
      Object.values(flow.links).includes(step) &&
      opened(file, (db) => db.query(returned).get(id, JSON.stringify(flow.links), step))
    )
      throw new Error("session_park: check the returned lane result before parking");
  }
  const part = /^(msg_[A-Za-z0-9_]+)#(\d+)$/u.exec(source);
  if (wake.kind === "wait") {
    if (wake.at > Date.now() + 30 * 60_000)
      throw new Error("session_park: use at most 30 minutes for a job recheck, never a delay or soak");
    if (part && opened(file, (db) => db.query(status).get(id, part[1], `$[${part[2]}]`, quote, Date.now() - 300_000)))
      return;
    throw new Error(jobProof);
  }
  if (wake.kind === "blocked" && fromPeer(file, id, wake.on, check)) return;
  if (answered(file, id, basis)) return;
  if (
    opened(file, (db) =>
      part
        ? flow?.approval &&
          flow.source.includes(quote) &&
          db.query(proposal).get(id, part[1], `$[${part[2]}]`, flow.approval, quote)
        : db.query(said).get(id, source, quote),
    )
  )
    return;
  if (wake.kind === "dependency")
    throw new Error(
      "session_park: quote where Cullyn approved this check in his message, card answer or the running workflow. Mail and assignments don't count. If he hasn't approved it, ask once with `questions` and `approval: true`.",
    );
  throw new Error(
    wake.kind === "blocked"
      ? "session_park: cite the actual prerequisite in this session’s scope or direct peer mail. Keep working on anything independent."
      : "session_park: quote the agreed timing from Cullyn’s message, answer or approved proposal. Propose a new time or soak with ask:true.",
  );
}
