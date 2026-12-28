import type { Database } from "bun:sqlite";
import type { Plugin } from "@opencode/plugin";
import { askedQuestion } from "../../compact/guard.ts";
import { deciding, reserve } from "../../mail/admission.ts";
import { current } from "../../mail/store.ts";
import { api as question } from "../../question/rpc.ts";
import { running } from "../../run/state.ts";
import { quiet } from "../ask.ts";
import { carry } from "../request.ts";
import { active, load, type Group, type Ledger, type Write } from "./ledger.ts";
import { checkpointID } from "./recovery.ts";
import { roster, snapshot } from "./roster.ts";

const interval = 30_000;
const unsafe = `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT child.id FROM session_v2 child JOIN tree ON child.parent_id=tree.id
  )
  SELECT 1 FROM session_v2 s WHERE s.id IN tree AND (
    s.revert IS NOT NULL OR s.time_compacting IS NOT NULL OR s.time_suspended IS NOT NULL
    OR s.time_busy > coalesce(s.time_idle,-1) OR s.idle_outcome IS NOT 'succeeded'
    OR EXISTS (SELECT 1 FROM session_inbox WHERE session_id=s.id)
    OR EXISTS (SELECT 1 FROM session_message WHERE session_id=s.id AND type IN ('user','synthetic','compaction')
      AND seq > coalesce((SELECT max(seq) FROM session_message WHERE session_id=s.id AND type='idle'), -1))
    OR EXISTS (SELECT 1 FROM job WHERE session_id=s.id AND status='running')
    OR s.id IN (SELECT value FROM json_each(?3))
  )
  UNION ALL SELECT 1 FROM session_message WHERE session_id=?1 AND id=?2
  LIMIT 1`;

function candidate(db: Database, ledger: Ledger, group: Group, id: string) {
  const fact = roster(db, ledger, [id]).get(id);
  if (
    !fact ||
    fact.out ||
    fact.held ||
    fact.metadata.parkAsk ||
    fact.metadata.parkReturn ||
    fact.review === "pending" ||
    fact.review === "starting" ||
    group.members.find((member) => member.id === id)?.binding !== fact.binding
  )
    return false;
  return !db.query(unsafe).get(id, checkpointID(group, id), JSON.stringify(running().map((run) => run.sessionID)));
}

export function checkpoint(ctx: Plugin.Context, file: string, write: Write) {
  let cursor = 0;
  return async () => {
    const ledger = load(file);
    if (Date.now() - ledger.checkpoint < interval) return;
    const pool = ledger.groups.flatMap((group) =>
      group.phase !== "active" ? [] : group.members.map(({ id }) => ({ group, id })),
    );
    if (!pool.length) return;
    const { group, id: sessionID } = pool[cursor++ % pool.length];
    const safe = () => snapshot(file, (db) => candidate(db, ledger, group, sessionID));
    if (!safe() || deciding(file, sessionID)) return;
    const session = await ctx.session.get({ sessionID });
    if (!(await carry(file, session, Date.now())) || !(await quiet(ctx, file, session, {}))) return;
    if (askedQuestion(await ctx.session.context({ sessionID }))) return;
    const { questions, omitted } = await ctx.rpc(question).list({ root: sessionID, since: Date.now() });
    if (questions.length || omitted) return;
    const box = current(file);
    if (!box || box.ledger(sessionID).received.some((letter) => letter.parked)) return;
    const id = checkpointID(group, sessionID);
    await write(async (before, save) => {
      if (active(before, sessionID)?.id !== group.id || Date.now() - before.checkpoint < interval || !safe()) return;
      const free = reserve(file, sessionID);
      if (!free) return;
      try {
        await save({ ...before, checkpoint: Date.now() });
        if (!safe() || deciding(file, sessionID)) return;
        await ctx.session.compact({ sessionID, id, delivery: "queue" });
      } finally {
        free();
      }
    });
  };
}
