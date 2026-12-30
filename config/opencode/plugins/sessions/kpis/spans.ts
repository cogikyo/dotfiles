import type { Database } from "bun:sqlite";
import { system } from "../../done/outcome.ts";
import { row as question, type Question } from "../../question/ledger.ts";
import { hasRunner } from "../../question/rpc.ts";
import { idleSince } from "../../question/store.ts";
import { running } from "../../run/state.ts";
import { flowKey } from "../../workflow/review.ts";
import { readFlow } from "../../workflow/state.ts";
import { doneRef, judge, working, type Found, type Shaped } from "../backlog.ts";
import { scan, type Episode, type Member } from "../idle.ts";
import { namespace } from "../snooze/key.ts";
import { active, read } from "../snooze/ledger.ts";
import { outcome } from "./events.ts";

export const minute = 60_000;
const parks = new Set(["manual", "qa", "personal", "work", "backburner"]);
type Status = "idle" | "hold" | "explained" | "out";
export type Span = { start: number; end: number; status: Status };
export type Task = { id: string; created: number; closed: number | null; task: number };
export type Probe = (groups: Member[][]) => Promise<Found["live"][]>;

function dropped({ state, tool, detail }: Episode) {
  if (state === "withheld") return tool === "done";
  if (state !== "withdrawn") return false;
  if (tool === "done") return system(detail);
  if (tool === "publish") return detail === "gone";
  if (tool === "workflow") return detail === "withdrawn";
  return (tool === "question" || tool === "finished") && detail === "mail";
}

function unresolved({ finish, hold, questions }: ReturnType<typeof judge>): Status {
  if (questions.some((q) => q.state !== "open")) return "out";
  if (finish && finish.state !== "answered" && !dropped(finish)) return "out";
  return !hold || dropped(hold) ? "idle" : "out";
}

function classify(row: Shaped, found: Found, snoozed: boolean): Status {
  const result = judge(row, found);
  const { status } = result;
  if (row.role === "unknown") return "out";
  if (row.park && parks.has(row.park)) return "hold";
  if (status === "active" || status === "waiting") return "explained";
  if (snoozed) return "hold";
  if (status === "parked") return "explained";
  if (status === "held") return "hold";
  if (status === "quiet") return "idle";
  return status === "unresolved" ? unresolved(result) : "out";
}

function flow(db: Database, id: string) {
  const stored = db
    .query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?")
    .get(namespace("workflow") + flowKey(id));
  try {
    return stored ? readFlow(JSON.parse(stored.value)) : undefined;
  } catch {
    return null;
  }
}

export function survey(db: Database, tasks: Task[], cards: Question[], now: number) {
  const roots = new Set(tasks.filter((t) => t.task && !t.closed).map((t) => t.id));
  const groups = read(db);
  const closed = new Set(
    db
      .query<{ id: string }, []>(
        `SELECT id FROM session_v2 WHERE time_archived IS NOT NULL OR
     iif(json_valid(metadata),json_type(metadata,'$.closed') IS NOT NULL,0)`,
      )
      .all()
      .map((r) => r.id),
  );
  const askers = new Set(cards.filter((q) => q.state === "open" && roots.has(q.root)).map((q) => q.asker));
  const idle = idleSince(db, askers);
  const questions = Map.groupBy(cards, (q) => q.root);
  const pending: Member[][] = [];
  const runs = running(new Set(cards.filter((q) => hasRunner(q) && roots.has(q.root)).map((q) => q.id)));
  const scanned = scan(db, { limit: roots.size }, "main", { roots, runs, client: "lab" }).map((entry) => {
    const { id } = entry;
    const item: Shaped = { ...entry, updated: new Date(entry.updated).toISOString() };
    if (item.finish?.after.includes("user")) {
      delete item.finish;
      if (item.hold?.state !== "unknown") item.gaps = item.gaps.filter((gap) => gap !== "decision unreadable");
    }
    if (item.hold?.tool === "park" && item.hold.state === "held") item.hold = { ...item.hold, state: "other" };
    const ref = doneRef(item);
    const rows = (questions.get(id) ?? []).map((q) => {
      const at = idle.get(q.asker);
      return question(q, "", at === undefined ? undefined : now - at >= 15_000 ? "blocking" : "idle");
    });
    const found: Found = {
      live: [],
      flow: flow(db, id),
      ledger: { rows, omitted: 0 },
      outcome: ref && outcome(db, id, ref.messageID, ref.callID),
    };
    const decided = item.halted || working(item) || judge(item, found).status === "waiting";
    const index = decided ? -1 : pending.push(item.members.filter((m) => !closed.has(m.id))) - 1;
    return { item, found, index };
  });
  return async (probe: Probe) => {
    const live = await probe(pending);
    const statuses = new Map<string, Status>();
    for (const { item, found, index } of scanned) {
      if (index >= 0) {
        let at = 0;
        found.live = item.members.map(({ id }) => (closed.has(id) ? { forms: [], permissions: 0 } : live[index][at++]));
      }
      statuses.set(item.id, classify(item, found, !!active(groups, item.id)));
    }
    return statuses;
  };
}

export function sample(table: Database, statuses: Map<string, Status>, now: number, since: number) {
  const latest = table.query<Span, [string]>(
    "SELECT start,end,status FROM spans WHERE session=? ORDER BY start DESC LIMIT 1",
  );
  const extend = table.query("INSERT OR REPLACE INTO spans (session,start,end,status) VALUES (?,?,?,?)");
  const tasks = table.query<Task & { sample: number | null; status: Status | null }, [number]>(
    "SELECT * FROM roots WHERE task AND (closed IS NULL OR closed>=?1 AND (sample IS NULL OR sample<closed))",
  );
  const save = table.query("UPDATE roots SET sample=?,status=? WHERE id=?");
  for (const { id, created, closed, sample: previous, status } of tasks.all(since)) {
    const start = previous ?? Math.max(since, created);
    const end = Math.min(closed ?? now, now);
    const state = !status || end - start > 11 * minute ? "out" : status;
    if (start < end && (status || previous === null)) {
      const prior = latest.get(id);
      const merge = prior?.end === start && prior.status === state;
      extend.run(id, merge ? prior.start : start, end, state);
    }
    save.run(end, closed ? null : (statuses.get(id) ?? "out"), id);
  }
}
