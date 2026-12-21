import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { RootID } from "../drive/rpc.ts";
import { located, opened } from "../mail/store.ts";
import { summaries } from "../publish/ledger.ts";
import { api as publish, type Row } from "../publish/rpc.ts";
import { conceal, type Link } from "../sessions/query.ts";
import { active, eligible } from "../sessions/roles.ts";
import { api, Empty, List, type Snapshot } from "./rpc.ts";
import { Held, Receipts, Result, type Roster, store, Update } from "./store.ts";

type Session = Link & { archived: number | null; closed: number; automation: number; role: string | null };
const sessions = `
  SELECT id, parent_id AS parent, fork_session_id AS fork, title, time_archived AS archived,
    json_type(metadata, '$.closed') IS NOT NULL AS closed,
    json_type(metadata, '$.automation') IS NOT NULL AS automation,
    metadata -> '$.sessionRole' AS role
  FROM session_v2`;
const valid = Schema.is(RootID);

function visibility(rows: Session[]) {
  const hidden = conceal(rows);
  const visible = new Set<string>();
  let count;
  do {
    count = visible.size;
    for (const { id, parent, fork } of rows) {
      if (
        hidden.has(id) ||
        !valid(id) ||
        (parent !== null && !visible.has(parent)) ||
        (fork !== null && !visible.has(fork))
      )
        continue;
      visible.add(id);
    }
  } while (count !== visible.size);
  return visible;
}

function roster(file: string): Roster {
  const rows = opened(file, (db) => db.query<Session, []>(sessions).all());
  const visible = visibility(rows);
  const roots = new Set<string>();
  const coordinators = [];
  for (const { id, parent, title, archived, closed, automation, role } of rows) {
    if (!visible.has(id) || parent !== null || closed || automation || id.startsWith("ses_aut_")) continue;
    const session = {
      id,
      title: title ?? undefined,
      time: { archived: archived ?? undefined },
      metadata: { sessionRole: role ? JSON.parse(role) : undefined },
    };
    if (!eligible(session)) continue;
    roots.add(id);
    const assignment = active(session);
    if (assignment?.role === "coordinator" && /^session(?: pm)*$/iu.test(assignment.scope)) coordinators.push(id);
  }
  return { roots, visible, coordinator: coordinators.length === 1 ? coordinators[0] : undefined };
}

const instructions = [
  "Only the active Session PM can update pre-Publish priority. Read release_queue first; revision 0 only seeds a missing queue.",
  "Add an open root and short public label at the tail, then set its wait and explicit needs (replace all; later prerequisites move up).",
  "Grant picks the first ready release without outstanding needs. It does not approve, offer or land anything.",
  "Return the holder with a verified local landed Publish release_id from release_receipts, or null to restore it not ready.",
  "Withdraw removes a pending release with no dependents. withdraw_hidden removes all currently hidden rows including a hidden holder; confirm the count.",
].join(" ");

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value).replaceAll(/[<>&\u2028\u2029]/gu, "xxxxxx"));

function enrich(file: string, view: Snapshot, rows: readonly Row[]): Snapshot {
  try {
    const changes = [];
    let size = bytes(view);
    for (const change of summaries(file, rows)) {
      size += bytes(change) + Number(changes.length > 0);
      if (size > 64 * 1024) break;
      changes.push(change);
    }
    return { ...view, changes };
  } catch {
    return view;
  }
}

export default Plugin.define({
  id: "releases",
  async setup(ctx) {
    const file = located(ctx.app.channel);
    const queue = store(file, () => roster(file));
    const evidence = async (signal?: AbortSignal) => {
      try {
        return (await ctx.rpc(publish).list({}, { signal })).releases;
      } catch {
        return undefined;
      }
    };
    const list = async () => {
      const rows = await evidence(AbortSignal.timeout(2000));
      const view = queue.list();
      return view && rows?.length ? enrich(file, view, rows) : view;
    };
    await ctx.rpc.register(api, {
      list,
      move: async (input) => queue.move(input),
    });
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "release_receipts",
        description:
          "Session PM only. List unspent local Publish receipts that landed during this grant. Pass the current revision and holder id. Verify which publisher landed the holder's work before returning it.",
        input: Held,
        output: Receipts,
        options: { namespace: "opencode", codemode: true },
        execute: async (input, context) => {
          const output =
            "automation" in context && context.automation
              ? null
              : queue.receipts(context.sessionID, input, await evidence());
          return { output, content: JSON.stringify(output) };
        },
      });
      editor.add({
        name: "release_queue",
        description:
          "Read desktop priority before Publish, with the current grant, pending order, prerequisites and revision. Null means unseeded or unavailable.",
        input: Empty,
        output: List,
        options: { namespace: "opencode", codemode: true },
        execute: async () => {
          const output = await list();
          return { output, content: JSON.stringify(output) };
        },
      });
      editor.add({
        name: "release_update",
        description: instructions,
        input: Update,
        output: Result,
        options: { namespace: "opencode", codemode: true },
        execute: async (input, context) => {
          if ("automation" in context && context.automation)
            return { output: { status: "unauthorized" as const }, content: "Unauthorized." };
          const rows = input.action.kind === "return" && input.action.release_id ? await evidence() : undefined;
          const output = queue.update(context.sessionID, input, rows);
          return { output, content: JSON.stringify(output) };
        },
      });
    });
  },
});
