import type { Database } from "bun:sqlite";
import type { SessionPrompt } from "@opencode/plugin/promise/session";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { Option, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { current } from "../decision.ts";
import { halted } from "../hold.ts";
import { mode } from "./ledger.ts";
import type { Fact } from "./roster.ts";
import { Why, type Control, type Group } from "./terms.ts";

const pause =
  /^(?:paused?|snoozed?|hold)(?: work| this project| [a-z0-9-]+ (?:before starting the app|now that [a-z-]+(?:, [a-z-]+)*, and [a-z-]+ are done))? to $/u;
const back =
  /^(?: until you're (?:back|ready to (?:come back to it|start the app))|; [a-z0-9.-]+ stays offline until you're back)$/u;

function savesUsage(why: string) {
  const line = why.toLowerCase().replaceAll("’", "'").replace(/\.$/u, "");
  if (/\b(?:not|no|never|if|unless|maybe|nothing)\b/u.test(line)) return false;
  const parts = line.split("save usage");
  if (parts.length !== 2) return false;
  const [before, after] = parts;
  return (!before || before === "to " || pause.test(before)) && (!after || back.test(after));
}

export function exclusion(group: Group, matches = savesUsage) {
  if ("partial" in group) return "partial";
  if (group.phase === "proposed") return "proposed";
  if (group.wake.kind !== "manual") return group.wake.kind;
  if (!matches(group.why)) return "other";
}

const valid = Schema.is(Why);

function command(raw: string) {
  const text = raw.trim();
  if (/^release all projects snoozed to save usage\.?$/i.test(text)) return savesUsage;
  const why = /^release all projects snoozed for exactly \[([^[\]]+)\]$/i.exec(text)?.[1];
  if (valid(why)) return (reason: string) => reason === why;
}

const empty = Schema.optional(Schema.Tuple([]));
const metadata = Schema.Struct({
  origin: Schema.optionalKey(Schema.Literal("lab")),
  seen_at: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
}).check(Schema.makeFilter(({ origin, seen_at }) => !origin || seen_at !== undefined));
const plain = Schema.decodeUnknownOption(
  Schema.Struct({
    text: Schema.String,
    time: Schema.optionalKey(Schema.Unknown),
    files: empty,
    agents: empty,
    skills: empty,
    metadata: Schema.optional(metadata),
  }),
  { onExcessProperty: "error" },
);

const live = `
  SELECT 1 FROM session_v2 s JOIN session_message m ON m.session_id=s.id
  WHERE s.id=?1 AND m.id=?2 AND m.data ->> '$.agent'='collab' AND json_type(m.data,'$.time.completed') IS NULL
    AND (s.agent IS NULL OR s.agent='collab')
    AND (s.time_suspended IS NULL OR s.time_suspended BETWEEN s.time_busy AND ?3)
    AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id=?1 AND seq>?4
      AND type NOT IN ('assistant','synthetic','system'))`;

type Steer = { sessionID: string; messageID: string; control: Control; text: string; submitted: number; seen?: number };
export type Request = { id: string; at: number; matches: (why: string) => boolean };

function direct(db: Database, call: ToolContext, steer: Steer): Request | undefined {
  const { sessionID, messageID } = call;
  const row = current(db, call);
  if (!row || row.id !== steer.messageID || row.waiting || halted(db, sessionID, row)) return;
  if (!db.query(live).get(sessionID, messageID, row.delivered, row.seq)) return;
  const input = Option.getOrUndefined(plain(JSON.parse(row.data)));
  if (!input || input.text !== steer.text || input.metadata?.seen_at !== steer.seen) return;
  if (!Number.isSafeInteger(row.delivered) || row.delivered > Date.now()) return;
  const seen = steer.seen ?? row.delivered;
  if (seen > row.delivered) return;
  const at = Math.min(steer.submitted, seen);
  const matches = command(input.text);
  if (matches) return { id: `pm/${row.id}`, at, matches };
}

export function instructions() {
  let steer: Steer | undefined;
  let last: string | undefined;
  const prompt = ({ sessionID, messageID, prompt: body, metadata: meta, delivery }: SessionPrompt) => {
    const submitted = Date.now();
    if (steer?.sessionID === sessionID) steer = undefined;
    if (!command(body.text)) return;
    const duplicate = last === messageID;
    last = messageID;
    if (duplicate || delivery !== "steer") return;
    const input = Option.getOrUndefined(plain({ ...body, metadata: meta }));
    if (!input) return;
    const seen = input.metadata?.seen_at;
    try {
      const control = mode();
      if (control.release_root === sessionID)
        steer = { sessionID, messageID, control, text: body.text, submitted, seen };
    } catch {
      return;
    }
  };
  const request = (db: Database, call: ToolContext, control: Control, caller?: Fact) => {
    if (!steer || call.sessionID !== steer.sessionID || !isDeepStrictEqual(control, steer.control)) return;
    if (
      caller?.role !== "coordinator" ||
      caller.fork ||
      caller.undo ||
      caller.compacting !== null ||
      caller.metadata.automation !== undefined ||
      call.signal.aborted
    )
      return;
    return direct(db, call, steer);
  };
  return { prompt, request };
}
