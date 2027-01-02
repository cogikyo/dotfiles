import { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { Effect, Fiber, Option, Schema } from "effect";
import { fileURLToPath } from "node:url";
import { isCollab } from "../collab/rules.ts";
import { requireParkTopic } from "../commons/members.ts";
import { Name } from "../commons/policy.ts";
import { checkpoint } from "../compact/park.ts";
import { api as focus, RootID } from "../focus/rpc.ts";
import { deciding } from "../mail/admission.ts";
import { cancel, nextSweep } from "../mail/backstop.ts";
import { located, opened } from "../mail/store.ts";
import { keep } from "../openai/preference.ts";
import { shipping } from "../publish/set.ts";
import { alignment } from "./align.ts";
import { aside } from "./aside.ts";
import { carded, events, proposals } from "./ask.ts";
import { Basis } from "./basis.ts";
import { type Shaped, survey } from "./backlog.ts";
import { saveCalls, type Refresh } from "./calls.ts";
import { hiddenRoot, saved as defaults } from "./choices.ts";
import { measure } from "./context.ts";
import { readDashboard } from "./dashboard.ts";
import { admitted, requestedClear, watching } from "./decision.ts";
import { opener } from "./handoff.ts";
import { inventory, waits } from "./inventory.ts";
import { Resolution, Resolve, resolve } from "./issues.ts";
import { jobs } from "./jobs.ts";
import { readKpis } from "./kpis.ts";
import { lookup } from "./lookup.ts";
import { read } from "./messages.ts";
import {
  catalog,
  followDefault,
  models,
  orchestratorDefault,
  roleDefaults,
  select,
  setModel,
  setOrchestratorDefault,
  setRoleDefaults,
} from "./model.ts";
import { notices, parkNotice } from "./notices.ts";
import { Asked, kinds, Park, parked, proofName, waitAlarm } from "./park.ts";
import { settling } from "./proof.ts";
import { render } from "./query.ts";
import { readReach } from "./reach.ts";
import { continuations, questionChange, recovery, terminal } from "./recovery.ts";
import { rename } from "./rename.ts";
import {
  active,
  automated,
  effective,
  leads,
  eligible,
  grants,
  kind,
  Named,
  naming,
  note,
  proposal,
  recover,
  RoleInput,
  roles,
  Roster,
  sameRole,
  Term,
  unchanged,
} from "./roles.ts";
import { api, limits, type Change, type Limit, type Saved } from "./rpc.ts";
import { missing, requests } from "./request.ts";
import { backoff, checks } from "./quiet.ts";
import { accounts } from "./served.ts";
import { readProviderStats } from "./stats.ts";
import { projects } from "./snooze/server.ts";
import { idleGroups } from "./snooze/roster.ts";
import { opening, stops } from "./stops.ts";
import { identify, managed, observe } from "./switches.ts";
import { flags, reopen, retag, revise, same, states, tag, title } from "./tags.ts";
import { releases } from "./unpark.ts";
import { timers } from "./wait.ts";
import { build, parks } from "./wake.ts";
import { admitting, parkWrite, serial } from "./writes.ts";

const cap = 1000;
const offerEvent = Schema.is(Schema.Struct({ type: Schema.Literals(events) }));

const capped = `
  WITH RECURSIVE tree(id, root, waiting, outcome) AS (
    SELECT id, id, 0, NULL FROM session_v2 WHERE id IN (SELECT value FROM json_each(?1))
    UNION ALL
    SELECT child.id, tree.root,
      child.time_busy IS NOT NULL AND (child.time_idle IS NULL OR child.time_busy > child.time_idle),
      child.idle_outcome
    FROM tree JOIN session_v2 AS child ON child.parent_id = tree.id
    WHERE json_extract(child.metadata, '$.closed') IS NULL
  )
  SELECT id AS sessionID, root, waiting FROM tree
  WHERE CASE
    WHEN waiting THEN (SELECT json_extract(data, '$.retry.error.type') FROM session_message
      WHERE session_id = tree.id AND type = 'assistant' ORDER BY seq DESC LIMIT 1)
    WHEN outcome = 'failed' THEN (SELECT json_extract(data, '$.error.type') FROM session_message
      WHERE session_id = tree.id AND type = 'idle' ORDER BY seq DESC LIMIT 1)
  END IN (SELECT value FROM json_each(?2))`;

export const limited = (file: string, roots: readonly string[]): Limit[] =>
  opened(file, (db) =>
    db
      .query<{ sessionID: string; root: string; waiting: number }, [string, string]>(capped)
      .all(JSON.stringify(roots), JSON.stringify(limits))
      .map(({ sessionID, root, waiting }) => ({ sessionID, root, waiting: waiting === 1 })),
  );

const text = (description: string) => Schema.optional(Schema.String.annotate({ description }));
const flag = (description: string) => Schema.optional(Schema.Boolean.annotate({ description }));
const count = (description: string, maximum = Number.MAX_SAFE_INTEGER) =>
  Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })).annotate({ description }));

const Input = Schema.Struct({
  query: Schema.Literals(["list", "text", "reasoning", "tools", "part", "activity", "idle", "sql"]),
  session: text("Session ID; required for text, reasoning, tools, and activity."),
  part: text(
    "Part address `<message ID>#<content index>`, or a bare message ID for non-assistant text; required for part.",
  ),
  directory: text("list: exact session directory."),
  agent: text("list: exact session agent, such as `collab`; sessions left on the default agent store none."),
  parent: text("list: children of this session ID."),
  nested: flag("list: include child sessions at every level."),
  since: text("list: earliest time_updated; text, reasoning, tools: earliest created. ISO 8601."),
  until: text("list: latest time_updated; text, reasoning, tools: latest created. ISO 8601."),
  role: Schema.optional(
    Schema.Literals(["user", "assistant"]).annotate({ description: "text, reasoning: message role." }),
  ),
  synthetic: flag("text: include harness-injected text (synthetic, system, skill, compaction summary); default false."),
  match: text("text, reasoning: case-insensitive substring."),
  tool: text("tools: exact tool name, such as `shell` or `skill`."),
  from: count("part: output character offset for paging long output."),
  sql: text("sql: one SELECT or WITH statement with `?` placeholders."),
  params: Schema.optional(
    Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null])).annotate({
      description: "sql: placeholder values.",
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: cap })).annotate({
      description: `Row limit, at most ${cap}; defaults to 12 for list and 20 otherwise.`,
    }),
  ),
  offset: count("Rows to skip for paging."),
});

export type Query = typeof Input.Type & { readonly limit: number };

const Output = Schema.Struct({
  rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)).annotate({
    description: "Result rows in query order; strings longer than 50,000 characters end in `…`.",
  }),
  hidden: Schema.Int.annotate({ description: "Sessions hidden from agents by the refusals flag." }),
});

const Reply = Schema.Union([
  Schema.Struct({ ...Output.fields, content: Schema.String }),
  Schema.Struct({ error: Schema.String }),
]);

const description = [
  "Read-only session history: `tools.opencode.sessions` inside `execute` returns `{ rows, hidden }`; `hidden` is store-wide.",
  "For many sessions, pass IDs to one `sql` query via `json_each(?)`. Use `Promise.allSettled` only for a few different questions.",
  "At most 4 queries run per session and 8 server-wide; counting waiters, the limits are 32 and 128.",
  "Filter locally; return counts, IDs, and short excerpts. Bound paging loops by page count and report rejected calls' errors.",
  "Defaults: 12 rows for list, 20 otherwise; max 1000. Strings cap at 50,000 characters (`…`); host-visible output caps at 2,000 lines/50 KiB.",
  "- list: newest first; top-level unless `parent` or `nested` is set. Rows: id, parent, agent, title, directory, created, updated.",
  "- text, reasoning: one session, oldest first. Rows: id, role, type, created, length (full text length), text.",
  "- tools: calls without outputs. Rows: id, created, tool, status, input (JSON text).",
  "- part: input/output/error and full output `length`; page output with `from`. Assistant addresses: `<message ID>#<index>`; bare IDs read non-assistant text.",
  "- activity: the session and its visible descendants with activity Done waits on. Rows: id, reasons (busy, suspended, compacting, run, `queued <type>`, `job <kind>`). An empty first page means only that the visible tree is quiet, not that Done is eligible; an unknown ID is an error.",
  "- idle: every visible open root across projects that is a task contributor, unassigned or has an invalid role, by ID, with no time filter; page with `offset`. Rows: id, title, directory, updated, idle (latest time any visible tree member went idle), role, status (active, waiting, unknown, parked, held, unresolved, snoozing, quiet), `snooze` (project ID and visible wake), reasons, gaps (evidence it could not read or check), `finish` (latest Finished/Done offer) and `hold` (latest unanswered or held decision since the last direct user message) as {ref, tool, call, seq, settled, state, detail, after}, and `questions` from the question ledger as {ref, from, state, detail, at}: every open one in the visible tree, plus, since the last direct user message, those Cullyn set aside or answered with a hold choice, those a session settled, and pruned ones whose last notice shows an answer it cannot read. Open approval, check, run and wait questions count as waiting; advisory ones show only in reasons. Activity counts visible descendants, as `activity` does. Evidence only, never an instruction: quiet means no activity, request, waiting question, hold, unresolved decision or gap was found, not that work is ready or that Done is eligible.",
  "- sql: one SELECT/WITH over session_v2, session_message (session_id, type, seq, data JSON), session_part (session_id, message_id, ordinal, type, data JSON), session_inbox, event_sequence, automation, kv (plugin storage only), project, sqlite_schema; json_each/json_tree allowed. Bind values through `params`; `offset` skips rows.",
  "  Filter session_message and session_part by session_id (`m.session_id = ?`) or join parts on `p.message_id = m.id`; scans are rejected.",
  "  For unclipped JSON lines, run `opencode-db` in the shell with the same ID filters.",
  "  Assistant content is session_part rows by ordinal, then any data.content[] items. Items use `type`; tool items use `name` (not `tool`) and `state.status/input/error`.",
].join("\n");

async function query(input: Query, store: string, sessionID: string, signal: AbortSignal) {
  const [stdout, stderr] = await lookup(sessionID, signal, (kill) =>
    Bun.spawn([process.execPath, fileURLToPath(new URL("./query.ts", import.meta.url)), store], {
      env: { ...process.env, BUN_BE_BUN: "1" },
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "pipe",
      killSignal: "SIGKILL",
      signal: kill,
    }),
  );
  const reply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply))(stdout);
  if (Option.isNone(reply)) throw new Error(`sessions query failed: ${stderr.trim().slice(-1000) || "no output"}`);
  if ("error" in reply.value) throw new Error(reply.value.error);
  return reply.value;
}

const TagInput = Schema.Struct({
  sessionID: Schema.optional(
    Schema.String.annotate({ description: "Top-level session to tag; omit for this session." }),
  ),
  state: Schema.optional(
    Schema.Literals([...states, reopen]).annotate({
      description: "Set a closing state, or `open` to reopen a closed session; omit to keep the current state.",
    }),
  ),
  flags: Schema.optional(
    Schema.Array(Schema.Literals(flags)).annotate({
      description: "Replace current flags; `refusals` stays even with `[]`.",
    }),
  ),
  add: Schema.optional(
    Schema.Array(Schema.Literals(flags)).annotate({
      description: "Add flags to current ones, or after `flags` if both are passed.",
    }),
  ),
});

const TagOutput = Schema.Struct({ sessionID: Schema.String, title: Schema.String });

const tagDescription = [
  "Tag a top-level session by replacing its title tag with an optional state and flags, keeping the rest of the title.",
  "`closed`, `archived`, and `research` mark the session closed; `open` reopens only a `closed` session (no-op if already open, refuses `archived`, `research`, or an uncleared `todo` flag); omit `state` to keep the current state.",
  "`flags` replaces flags (`refusals` stays even with `[]`); `add` adds to them, after `flags` if both are passed; omit both to keep them. Repeating a call changes nothing.",
  "Only top-level sessions can call it. It won't close another session that has a card open for Cullyn, a command he started, or an approved Publish set still running.",
].join(" ");

const ModelInput = Schema.Struct({
  sessionID: Schema.String.annotate({ description: "Top-level session to switch." }),
  model: Schema.String.annotate({
    description: "`provider/model#variant`; omit `#variant` for the default.",
  }),
});

const ModelOutput = Schema.Struct({ sessionID: Schema.String, model: Schema.String });

const modelDescription = [
  "Switch an open Collab root temporarily, even when the user asked. Ends when its role changes or the user sets that role's Dashboard default.",
  "Starts no turn. Refuses user pins, usage waits and REFUSALS sessions. For a lasting pin the user picks on Lab or changes the model or effort in the terminal.",
  "Only top-level sessions can call it.",
].join(" ");

const RoleOutput = Schema.Struct({
  sessionID: Schema.String,
  role: Schema.NullOr(Named),
  term: Schema.optional(Term),
  scope: Schema.optional(Schema.String),
  title: Schema.String,
  renamed: Schema.Boolean.annotate({ description: "Whether the naming rule changed the title." }),
  park: text("What happened to its park, if it had one."),
});

function roleName({ current, next, title: shown }: Change, under?: string) {
  if (!next || (under !== undefined && sameRole(current, next))) return;
  return naming(next, shown ?? "");
}

const roleDescription = [
  "Assign, change, or clear (`role: null`) a top-level session's role. Owners and PMs manage roles with it. Any session can make one it opens a Contributor or Maintainer, or itself when it has no role and no Owner or PM directs it. Any other session needs the user's yes to assign Owner or PM.",
  'Use `contributor` with `term: "task"` for a Contributor delivering one result or `term: "ongoing"` for a Maintainer keeping one goal going until retired.',
  "Other roles reject `term`; `scope` is required unless clearing.",
  "A title that doesn't match the role's naming rule is renamed (Owner `ONEWORD`, PM `NAME PM`, Contributor and Maintainer `Title Case`); clearing keeps the title, and so does `under` with the same role and scope.",
  "`under` sets which top-level session this one reports to. It refuses a loop.",
  "Making a parked session an Owner or PM also ends its park and wakes it once. If Cullyn stopped it or it has a staged undo, the role is saved and the park stays. `park` in the result says which.",
  "It checks the title and role again right before saving and fails as stale if either changed; read it again before retrying.",
  "Only top-level sessions can call it; refuses closed, archived, research, and other REFUSALS sessions.",
].join(" ");

const orderCap = 40;

const OrderInput = Schema.Struct({
  sessions: Schema.Array(RootID)
    .check(Schema.isMaxLength(orderCap))
    .annotate({
      description: `Session IDs, most important first, at most ${orderCap}; [] clears.`,
    }),
});

const OrderOutput = Schema.Struct({ sessions: Schema.Array(Schema.String) });

const isRoster = Schema.is(Roster);

async function visibleRoster(ctx: Plugin.Context, store: string, { pm, maintainers }: typeof Roster.Type) {
  const ids = pm ? [pm, ...maintainers] : maintainers;
  const targets = await Promise.all(
    ids.map((sessionID) =>
      ctx.session.get({ sessionID }).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      }),
    ),
  );
  const { roots } = inventory(store);
  const valid = new Set<string>();
  for (const target of targets) {
    if (!target || !roots.has(target.id)) continue;
    const role = active(target);
    if (role && kind(role) === (target.id === pm ? "coordinator" : "ongoing")) valid.add(target.id);
  }
  return { ...(pm && valid.has(pm) && { pm }), maintainers: maintainers.filter((id) => valid.has(id)) };
}

const ParkInput = Schema.Struct({
  ask: Schema.optional(
    Schema.Literal(true).annotate({
      description: "Offer a hold for review in the target's Waiting list. Starts no alarm or peer request.",
    }),
  ),
  sessionID: Schema.optional(
    Schema.String.annotate({ description: "Top-level session to park or unpark; omit for this session." }),
  ),
  why: text(
    "Short, specific reason shown in Parked. Omit wake instructions and next steps. One line, at most 120 Unicode characters.",
  ),
  next: text("The exact next step when the session comes back."),
  topic: Schema.optional(
    Name.annotate({ description: "Open topic in your space to join and show as blocked on while parked." }),
  ),
  note: text("Optional user note, at most 32 KiB."),
  basis: Schema.optional(
    Basis.annotate({
      description:
        "Required for a quiet wait, self-park or handoff only. An Owner or PM parking itself needs it only for `wait` or a check in `wake.automation`.",
    }),
  ),
  handoff: Schema.optional(
    Schema.String.check(Schema.isPattern(/^msg_[A-Za-z0-9]+$/u)).annotate({
      description:
        "Only for an assigned Owner, PM or Maintainer accepting a specific result. ID of the direct mail from the waiting session. Set blocked.on to yourself. Never combine with ask or clear.",
    }),
  ),
  expectedAt: Schema.optional(
    Schema.Finite.annotate({ description: "Current park.at; required to clear a blocked link or another session." }),
  ),
  evidence: text(
    "What proves the exact condition when clearing blocked, dependency, check or review holds. An Owner or PM ending another session's park always says why here.",
  ),
  wake: Schema.optional(
    Asked.annotate({
      description:
        "When it comes back: wait (any result or optional `at` 1–30 minutes ahead, default 30), manual (ready work deferred), time or soak (`at` as ISO string or ms epoch; an Owner or PM with no work left can park itself with `time` and no `at`), usage (`provider` usage ID), blocked (`on` session ID and `condition`; sends the completion request), qa (`on` desk or phone), check (authorized read-only `command`, optional `cwd`; PM verifies), dependency (`on` exact condition and the `automation` ID of this session's approved `Park proof` check, or `human:true` for Cullyn's signal; an Owner or PM parking itself needs only `on`), review (`on` who or what is reviewing, when someone other than Cullyn checks the work; Cullyn, an Owner or a PM clears it), work, personal, or backburner.",
    }),
  ),
  resume: flag(
    "Pass true for an unchanged, approved next step. Required for a quiet wait or handoff. False freezes work until Cullyn’s input. Defaults to true only for usage, or when an Owner or PM parks itself.",
  ),
  clear: Schema.optional(Schema.Literal(true).annotate({ description: "Remove the park instead of setting one." })),
});

const ParkOutput = Schema.Struct({
  sessionID: Schema.String,
  park: Schema.optional(Park),
  receipt: Schema.optional(Schema.String),
});

function validateHandoff(input: typeof ParkInput.Type, caller: string) {
  if (input.handoff === undefined) return;
  if (
    input.ask ||
    input.clear ||
    input.expectedAt !== undefined ||
    input.evidence !== undefined ||
    input.wake?.kind !== "blocked" ||
    input.wake.on !== caller ||
    !input.sessionID ||
    input.sessionID === caller
  )
    throw new Error("session_park: handoff is only for accepting another session's blocked link to yourself");
}

const parkDescription = [
  "Park a top-level session with a reason, the exact next step, and a wake condition, or unpark it with `clear: true`.",
  "An Owner or PM can park itself with blocked, time or a dependency that has no `automation`, without `basis` or a card. It can't while a card is open or its project is snoozed, or over a park, freeze or stop from Cullyn. Mail still reaches it as if it were idle, and any new turn ends that park. If nothing wakes it, the server checks it again after 24 hours, then 48, then 96, doubling each time. Use the real trigger when there is one: blocked for a session, time for a date.",
  "Making a parked session an Owner or PM ends its park and wakes it once, unless Cullyn stopped it or it has a staged undo.",
  "Load park. Do independent work first. If Cullyn needs to act, ask the real question once at its source, never a Park question instead. Respect holds, open decisions and dismissals.",
  "For everyone else, and for any handoff, quiet waits require resume:true and basis showing why all remaining work needs one prerequisite. A root may wait on one open peer's exact result (blocked), a time or soak Cullyn agreed to (1 minute to 366 days ahead), or its own scheduled check that Cullyn approved (dependency with `automation`). A booking by a peer is not agreement.",
  "Any root, Owners and PMs included, parks on an approved check with `basis` and no second menu pick, only when that check is all it still waits for. Put what it checks and how often in why. The park ends once, on proof or a confirmed failure. A failure never means the condition was met.",
  "A job that reports back needs no park. Only Collab can set its own wait to recheck an external job verified running now. Use 1–30 minutes, never a delay, soak or peer wait. Relay the receipt. Do not add another alarm.",
  "Pass `topic` to join an open topic in the same space and show what the session is waiting for there. Only an applied park joins.",
  "As the assigned Owner, PM or Maintainer, read the direct handoff and sender’s history before accepting its one missing result with handoff. Assignment and status mail alone never qualify.",
  "Apply a fresh Park menu pick directly. Other holds need ask:true, including new dates, freezes and parks of other sessions outside handoff. An Owner or PM parking itself needs it only for a freeze or another kind of wake. Give the reason, exact trigger and next action in plain words without paths, IDs or commands. Never register a script for a proposal or repeat an offer.",
  "An active Owner or PM can end any other session's park with clear, expectedAt and evidence saying why, unless Cullyn stopped that session. That wakes the session once with the reason, so send no extra mail to wake it. For everyone else, live blocked links need matching completed info mail, a non-waking retraction by the blocker with expectedAt and evidence, or Cullyn’s explicit release. Clearing grants no approval. Clearing your own park returns its release notice; follow it now.",
  "Only top-level sessions can call it; refuses closed, archived, research, and other REFUSALS sessions.",
].join(" ");

const ParkedInput = Schema.Struct({
  kind: Schema.optional(Schema.Literals(kinds).annotate({ description: "Only parks with this wake kind." })),
  due: flag("Only parks whose wake is due (true) or not due (false)."),
});

const ParkedOutput = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      directory: Schema.String,
      park: Park,
      due: Schema.Boolean,
      because: Schema.String,
    }),
  ),
});

const parkedDescription = [
  "List parked top-level sessions with whether each wake is due and one line saying why.",
  "Due: time and soak once `at` passes; usage when the provider's weekly windows are all spare or overclock is on; blocked when the blocker closed or is gone; qa desk while the desktop is unlocked.",
  "A due dependency is a repair alert only. Never clear it on this signal. Never wake wait parks here. Manual, work, personal, backburner, qa phone, check, and review parks are never due here. Load park before clearing: verify closed blockers, never assume success, and review check commands for authorization and safety.",
  "For work or personal, require Cullyn's explicit signal matching the kind and any scope in `why`. Review matches together per the park skill.",
  "Reconsider manual parks at review, wait for confirmation of a dependency, and raise backburner work only when worth pairing with active work.",
].join(" ");

// Host tools main sessions almost never call, listed without signatures so not every request carries them.
const unpinned = [
  "generate_image",
  "generate_video",
  "opencode_session_move",
  "opencode_worktree_create",
  "opencode_worktree_list",
  "opencode_worktree_remove",
];

export default Plugin.define({
  id: "sessions",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("sessions: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const store = located(ctx.app.channel);
    const keepCards = async (tool: string, caller: string, sessionID: string) => {
      if (sessionID === caller) return;
      if (shipping(sessionID))
        throw new Error(
          `${tool}: ${sessionID} is still running a Publish set Cullyn approved. Nothing changed. Try again once the set ends.`,
        );
      if (deciding(store, sessionID) || (await carded(ctx, sessionID)))
        throw new Error(
          `${tool}: ${sessionID} has a card open for Cullyn, or a command he started. Nothing changed. Try again once it's settled.`,
        );
    };
    const fail = (error: unknown) =>
      log(
        Effect.logError("sessions: lifecycle hook failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    const project = projects(
      ctx,
      store,
      async () => {
        await rpc.events.emit("snoozesChanged", {});
      },
      fail,
    );
    const parking = timers(ctx, store, fail, project.handBack);
    const asks = proposals(ctx, store, parking, fail);
    const aligned = alignment(ctx, store, fail, log);
    const unparks = releases(ctx, store, parking, fail);
    const posted = notices(ctx.storage, fail, parkNotice);
    const controller = new AbortController();
    const followable = async (under: string, caller: string) => {
      const above = under === caller ? undefined : await ctx.session.get({ sessionID: under });
      if (above?.parentID) throw new Error(`session_role: ${under} is a child session; follow a top-level one`);
      reachable(under, caller);
    };
    const reachable = (sessionID: string, caller: string) => {
      if (sessionID !== caller && hiddenRoot(store, sessionID))
        throw new Error(`session_role: ${sessionID} is hidden from agents by the refusals flag`);
    };
    const save = async (change: Change, under?: string): Promise<Saved | "cycle"> => {
      const { sessionID, current, next } = change;
      const session = await ctx.session.get({ sessionID });
      if (!eligible(session) || !unchanged(session, change)) return "stale";
      const { sessionRole, sessionOrder, sessionRoster, ...metadata } = session.metadata ?? {};
      if (under) metadata.origin = under;
      const changed = effective(current) !== effective(next);
      const write = async (title?: string) => {
        if (changed || under) {
          const choice = defaults();
          if (choice === null) throw new Error("sessions: unreadable model defaults");
          if (choice) {
            await identify(ctx, sessionID);
            if (managed(ctx, session)) {
              await observe(ctx, choice, session);
              keep(ctx.app.channel, session, choice);
              if (changed && session.outcome === "failed") metadata.waitRole = choice.roles[effective(next)].revision;
            }
          }
        }
        if (under) return ctx.rpc(focus).follow({ sessionID, under, ...(title !== undefined && { title }), metadata });
        await ctx.session.update({ sessionID, title, metadata });
        return "followed";
      };
      try {
        if (!next) {
          const moved = current || under ? await write() : "followed";
          if (changed && moved === "followed") await aligned.role(sessionID);
          return moved === "followed" ? "saved" : moved;
        }
        const name = roleName(change, under);
        if (next.root !== sessionID || (name && !name.proposed)) return "stale";
        const linked = !under || session.metadata?.origin === under;
        const proposed = name?.matches === false ? name.proposed : undefined;
        if (linked && !proposed && sameRole(current, next)) return "saved";
        metadata.sessionRole = next;
        if (sessionOrder !== undefined && current?.role === "coordinator" && next.role === "coordinator")
          metadata.sessionOrder = sessionOrder;
        if (sessionRoster !== undefined && current?.role === "owner" && next.role === "owner")
          metadata.sessionRoster = sessionRoster;
        const moved = await write(proposed);
        if (moved !== "followed") return moved;
        if (changed) await aligned.role(sessionID);
        return "saved";
      } catch (error) {
        fail(error);
        return "unconfirmed";
      }
    };
    const assign = async (change: Change, by?: Parameters<typeof unparks.assigned>[1], under?: string) => {
      const { sessionID } = change;
      const { saved, park } = await serial(sessionID, async () => {
        if (by) reachable(sessionID, by.id);
        const result = await save(change, under);
        if (result !== "saved") return { saved: result };
        if (change.current && change.current.role !== "contributor") return { saved: result };
        const notice = await unparks.assigned(sessionID, by).catch((error: unknown) => {
          fail(error);
          return "Couldn't finish ending its park. Clear it with `session_park`.";
        });
        return { saved: result, park: notice };
      });
      if (by) reachable(sessionID, by.id);
      if (saved === "cycle")
        throw new Error(`session_role: ${under} is ${sessionID} or already follows it, so this would be a loop`);
      return { saved, park };
    };
    const rpc = await ctx.rpc.register(api, {
      ...project.handlers,
      setRole: async (change) => (await assign(change)).saved,
      limited: async ({ roots }) => limited(store, roots),
      stops: async ({ roots }) => stops(store, roots),
      aside: async ({ roots }) => aside(store, roots),
      jobs: async ({ roots }) => jobs(store, roots),
      opening: async ({ root, idle }) => opening(store, root, idle),
      waits: async () => waits(store),
      catalog: () => catalog(ctx),
      models: () => models(ctx),
      orchestratorDefault: ({ roots }) => orchestratorDefault(aligned, roots),
      setOrchestratorDefault: (input, context) => setOrchestratorDefault(ctx, aligned, input, context),
      roleDefaults: ({ roots }) => roleDefaults(aligned, roots),
      setRoleDefaults: (input, context) => setRoleDefaults(ctx, aligned, input, context),
      followDefault: (input, context) => followDefault(ctx, store, aligned, input, context),
      setModel: (input, context) => setModel(ctx, store, aligned, input, context),
      context: async ({ roots }) => measure(store, roots),
      accounts: async ({ roots }) => accounts(store, roots),
      messages: async (input, { error }) => {
        const page = read(store, input);
        if (typeof page !== "string") return page;
        const { sessionID } = input;
        const why = page === "missing" ? "does not exist" : "is hidden by the refusals flag";
        return error(page, `sessions: ${sessionID} ${why}`, { sessionID });
      },
      providerStats: () => readProviderStats(store, controller.signal),
      reach: (_, context) =>
        readReach(store, AbortSignal.any([controller.signal, context.signal])).catch((error: unknown) => {
          fail(error);
          return context.error("unavailable", "sessions: reach unavailable", {});
        }),
      dashboard: () => {
        const began = performance.now();
        const reply = readDashboard(store, controller.signal);
        const follow = (refresh: Refresh) =>
          setImmediate(() => void saveCalls(store, controller.signal, refresh).catch(fail));
        void reply.then(
          () => follow(Math.round(performance.now() - began)),
          () => follow("failed"),
        );
        return reply;
      },
      kpis: (_, context) =>
        readKpis(store, controller.signal, context.signal).catch(() =>
          context.error("unavailable", "sessions: KPIs unavailable", {}),
        ),
      park: requests(ctx, store, asks),
      unpark: unparks.request,
      setTitle: rename(ctx, store),
    });
    await project.tools();
    await ctx.tool.transform((editor) => {
      for (const id of unpinned)
        editor.update(id, (tool) => {
          tool.options = {
            ...tool.options,
            codemode: Object.assign({}, tool.options?.codemode, { pinned: false }),
            pinned: undefined,
          };
        });
      editor.add({
        name: "sessions",
        description,
        input: Input,
        output: Output,
        options: { namespace: "opencode", codemode: true, pinned: true },
        execute: async (input, context) => {
          const { content, ...output } = await query(
            { ...input, limit: input.limit ?? (input.query === "list" ? 12 : 20) },
            store,
            context.sessionID,
            context.signal,
          );
          if (input.query !== "idle") return { output, content };
          const result = await survey(ctx, output.rows as unknown as readonly Shaped[], context.signal);
          const projects = idleGroups(store);
          const rows = result.map((row) => {
            const snooze = projects.get(row.id);
            if (!snooze) return row;
            const status =
              row.status === "quiet" || (row.status === "unknown" && row.gaps.every((gap) => gap === "not loaded"))
                ? "snoozing"
                : row.status;
            return { ...row, snooze, status, reasons: [...row.reasons, "project snoozing"] };
          });
          return { output: { rows, hidden: output.hidden }, content: render(rows, output.hidden) };
        },
      });
      editor.add({
        name: "session_tag",
        description: tagDescription,
        input: TagInput,
        output: TagOutput,
        options: { namespace: "opencode", codemode: true },
        execute: (input, context) => {
          const sessionID = input.sessionID ?? context.sessionID;
          return serial(sessionID, async () => {
            const caller = await ctx.session.get({ sessionID: context.sessionID });
            if (caller.parentID) throw new Error("session_tag: only top-level sessions can tag sessions");
            const session = sessionID === caller.id ? caller : await ctx.session.get({ sessionID });
            if (session.parentID)
              throw new Error(`session_tag: ${sessionID} is a child session; only top-level sessions take tags`);
            const current = tag(session.title);
            if (current?.flags.includes("refusals") && session.id !== caller.id)
              throw new Error(`session_tag: ${sessionID} is hidden from agents by the refusals flag`);
            const wanted = revise(current, input);
            if (wanted.state && !current?.state) await keepCards("session_tag", caller.id, sessionID);
            const shown = title(session);
            if (same(current, wanted))
              return { output: { sessionID, title: shown }, content: `Already tagged session ${sessionID}: ${shown}` };
            const next = retag(shown, wanted);
            if (!same(tag(next), wanted))
              throw new Error(`session_tag: ${sessionID}'s title starts with another tag; rename it before retagging`);
            if (wanted.state && parked(session.metadata)?.wake.kind === "wait")
              await parking.clear(session, { title: next });
            else await ctx.session.update({ sessionID, title: next });
            return { output: { sessionID, title: next }, content: `Tagged session ${sessionID}: ${next}` };
          });
        },
      });
      editor.add({
        name: "session_resolve",
        description:
          "/improve: record one verified fix on another state-tagged ISSUES root. Give a stable issue name (120 chars) and evidence (240), one line each, no secrets or transcripts. Set remaining false only for the last candidate. Retry an interrupted final write with identical input.",
        input: Resolve,
        output: Resolution,
        options: { namespace: "opencode", codemode: true },
        execute: (input, context) =>
          serial(input.sessionID, async () => {
            const output = await resolve(ctx, store, context.sessionID, input);
            return { output, content: JSON.stringify(output) };
          }),
      });
      editor.add({
        name: "session_model",
        description: modelDescription,
        input: ModelInput,
        output: ModelOutput,
        options: { namespace: "opencode", codemode: true },
        execute: async (input, context) => {
          const caller = await ctx.session.get({ sessionID: context.sessionID });
          if (caller.parentID) throw new Error("session_model: only top-level sessions can switch models");
          const model = input.model.trim();
          const result = await select(ctx, input.sessionID, () => ({ ref: Model.Ref.parse(model) }), {
            caller: caller.id,
          });
          if ("reason" in result) throw new Error(`session_model: ${result.text}`);
          const { session } = result;
          return {
            output: { sessionID: session.id, model },
            content: `Switched session ${session.id} "${session.title ?? ""}" to ${model}`,
          };
        },
      });
      editor.add({
        name: "session_role",
        description: roleDescription,
        input: RoleInput,
        output: RoleOutput,
        options: { namespace: "opencode", codemode: true },
        execute: async (input, context) => {
          const { sessionID } = input;
          const caller = await ctx.session.get({ sessionID: context.sessionID });
          if (caller.parentID || automated(caller, context))
            throw new Error("session_role: only top-level sessions can change roles");
          const next = proposal("session_role", sessionID, input);
          if (next && !grants(caller, next, input.requested))
            throw new Error(
              "session_role: only Owners and PMs can assign Owner or PM without the user's yes; ask with `questions`, then pass `requested: true`",
            );
          const session = sessionID === caller.id ? caller : await ctx.session.get({ sessionID });
          if (session.parentID)
            throw new Error(`session_role: ${sessionID} is a child session; only top-level sessions take roles`);
          reachable(sessionID, caller.id);
          if (!eligible(session))
            throw new Error(`session_role: ${sessionID} is ${tag(session.title)?.state ?? "closed or archived"}`);
          const current = recover(session) ?? null;
          const { under } = input;
          const change = { sessionID, title: session.title, current, next };
          const name = roleName(change, under);
          if (name?.issue) throw new Error(`session_role: ${name.issue}`);
          if (under) await followable(under, caller.id);
          const { saved, park } = await assign(change, caller, under);
          if (saved === "stale")
            throw new Error(`session_role: ${sessionID} is stale; its title or role changed, so read it again`);
          if (saved === "unconfirmed")
            throw new Error(
              `session_role: couldn't confirm the role or title on ${sessionID}; read it before retrying`,
            );
          const renamed = name?.matches === false;
          const shown = (renamed && name?.proposed) || title(session);
          if (!next)
            return {
              output: { sessionID, role: null, title: shown, renamed },
              content: `${current ? "Cleared the role on" : "No role to clear on"} session ${sessionID}; kept title: ${shown}`,
            };
          const { root, ...assigned } = next;
          return {
            output: { sessionID, ...assigned, title: shown, renamed, ...(park && { park }) },
            content: `Set session ${sessionID} to ${roles[kind(next)].label} (${next.scope}); ${renamed ? "renamed to" : "kept title"}: ${shown}${park ? `. ${park}` : ""}`,
          };
        },
      });
      editor.add({
        name: "session_order",
        description: "PMs only: save the order of your sessions for Lab, replacing the last one.",
        input: OrderInput,
        output: OrderOutput,
        options: { namespace: "opencode", codemode: true },
        execute: ({ sessions }, context) =>
          serial(context.sessionID, async () => {
            const caller = await ctx.session.get({ sessionID: context.sessionID });
            if (("automation" in context && context.automation) || active(caller)?.role !== "coordinator")
              throw new Error("session_order: only a top-level PM session can save an order");
            const repeated = sessions.filter((id, at) => sessions.indexOf(id) !== at);
            if (repeated.length) throw new Error(`session_order: listed twice: ${[...new Set(repeated)].join(", ")}`);
            if (sessions.includes(caller.id)) throw new Error(`session_order: leave out this session, ${caller.id}`);
            const { roots } = inventory(store);
            const bad = sessions.filter((id) => !roots.has(id));
            if (bad.length) throw new Error(`session_order: not open top-level sessions: ${bad.join(", ")}`);
            const { sessionOrder, ...metadata } = caller.metadata ?? {};
            if (sessions.length) metadata.sessionOrder = [...sessions];
            await ctx.session.update({ sessionID: caller.id, metadata });
            return {
              output: { sessions },
              content: sessions.length ? `Saved the order of ${sessions.length} sessions` : "Cleared the order",
            };
          }),
      });
      editor.add({
        name: "session_roster",
        description:
          "Owners only: read your Lab card links with {} or replace them with one optional PM and up to 40 distinct Maintainers. Pass { roster: { maintainers: [] } } to clear. Navigation only.",
        input: Schema.Struct({ roster: Schema.optional(Roster) }),
        output: Schema.Struct({ roster: Schema.NullOr(Roster) }),
        options: { namespace: "opencode", codemode: true },
        execute: ({ roster }, context) =>
          serial(context.sessionID, async () => {
            const { sessionID } = context;
            const caller = await ctx.session.get({ sessionID });
            const checkOwner = (session: typeof caller) => {
              if (automated(session, context) || active(session)?.role !== "owner")
                throw new Error("session_roster: only a top-level Owner session can use the roster");
            };
            checkOwner(caller);
            const links = roster ?? caller.metadata?.sessionRoster;
            if (links === undefined) return { output: { roster: null }, content: '{"roster":null}' };
            if (!isRoster(links)) throw new Error("session_roster: invalid roster");
            if (roster && (roster.pm === sessionID || roster.maintainers.includes(sessionID)))
              throw new Error("session_roster: leave out this session");
            const visible = await visibleRoster(ctx, store, links);
            if (roster) {
              if (visible.pm !== roster.pm || visible.maintainers.length !== roster.maintainers.length)
                throw new Error("session_roster: use open top-level sessions with the requested PM or Maintainer role");
              const fresh = await ctx.session.get({ sessionID });
              checkOwner(fresh);
              await ctx.session.update({ sessionID, metadata: { ...fresh.metadata, sessionRoster: visible } });
            }
            const output = { roster: visible };
            return { output, content: JSON.stringify(output) };
          }),
      });
      editor.add({
        name: "session_park",
        description: parkDescription,
        input: ParkInput,
        output: ParkOutput,
        options: { namespace: "opencode", codemode: true, pinned: true },
        execute: (input, context) => {
          const sessionID = input.sessionID ?? context.sessionID;
          const open = input.ask && opener(ctx.location);
          return parkWrite(sessionID, input.wake, async () => {
            const caller = await ctx.session.get({ sessionID: context.sessionID });
            if (caller.parentID) throw new Error("session_park: only top-level sessions can park sessions");
            if (input.clear && input.topic) throw new Error("session_park: topic goes with parking, not clearing");
            if (input.clear && input.ask) throw new Error("session_park: ask proposes a park, not a release");
            validateHandoff(input, caller.id);
            const session = await ctx.session.get({ sessionID });
            const lead = !input.ask && leads(session);
            const resume = input.resume ?? (lead && sessionID === caller.id ? true : undefined);
            const draft = input.clear
              ? undefined
              : await build(
                  { ...input, resume },
                  caller.id,
                  lead && !watching(input.wake) ? backoff(store, sessionID) : undefined,
                );
            if (
              draft?.wake.kind === "wait" &&
              (sessionID !== caller.id || context.agent !== "collab" || ("automation" in context && context.automation))
            )
              throw new Error("session_park: only Collab can set its own wait");
            if ("automation" in context && context.automation)
              throw new Error("session_park: automation code cannot park or clear sessions");
            if (session.parentID)
              throw new Error(`session_park: ${sessionID} is a child session; only top-level sessions park`);
            const current = tag(session.title);
            if (current?.flags.includes("refusals") && (draft?.topic || session.id !== caller.id))
              throw new Error("session_park: the target is hidden from agents by the refusals flag");
            if (current?.state) throw new Error(`session_park: ${sessionID} is ${current.state}`);
            if (draft) await keepCards("session_park", caller.id, sessionID);
            if (!draft) {
              const receipt = await unparks.clear(caller, session, {
                ...input,
                requested: () => requestedClear(store, context, session),
              });
              if (!receipt) return { output: { sessionID }, content: `Session ${sessionID} is not parked` };
              return { output: { sessionID, receipt }, content: receipt };
            }
            if (draft.topic) await requireParkTopic(store, session.id, draft.topic, context);
            if (input.ask) {
              if (draft.wake.kind === "wait") throw new Error("session_park: a work wait needs no offer");
              if (
                !eligible(caller) ||
                caller.id.startsWith("ses_aut_") ||
                tag(caller.title)?.flags.includes("refusals")
              )
                throw new Error("session_park: only open roots may propose a park");
              return asks.offer(session, { ...draft, wake: draft.wake }, open, context);
            }
            const admission =
              input.handoff !== undefined
                ? { handoff: input.handoff }
                : admitted(store, context, { target: sessionID, lead, wake: draft.wake });
            const { park, receipt } = await parking.set(
              session,
              admission === "hold" ? { ...draft, resume: false } : draft,
              typeof admission === "object" ? { ...admission, basis: input.basis } : "direct",
            );
            if (park.wake.kind === "wait") return { output: { sessionID, park, receipt }, content: receipt };
            if (sessionID !== caller.id) void checkpoint(ctx, store, sessionID, park).catch(fail);
            return { output: { sessionID, park, receipt }, content: `Parked session ${sessionID}. ${receipt}` };
          });
        },
      });
      editor.add({
        name: "parked",
        description: parkedDescription,
        input: ParkedInput,
        output: ParkedOutput,
        options: { namespace: "opencode", codemode: true, pinned: true },
        execute: async (input) => {
          const rows = await parks(store, input.kind);
          const output = { rows: rows.filter((row) => input.due === undefined || row.due === input.due) };
          return { output, content: JSON.stringify(output, null, 2) };
        },
      });
    });
    const quota = await recovery(ctx, store, fail);
    const restarts = continuations(ctx, store, { parking, unparks }, fail);
    await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
      await aligned.idle(sessionID);
      if (background.length) return;
      const session = await ctx.session.get({ sessionID });
      const park = parked(session.metadata);
      if (park?.checkpoint) void checkpoint(ctx, store, sessionID, park).catch(fail);
    });
    await ctx.session.hook("prompt", ({ sessionID, messageID, metadata }) => {
      const admission = async () => {
        const session = await ctx.session.get({ sessionID });
        const automation = metadata?.automation;
        if (automation && typeof automation === "object" && "name" in automation && automation.name === proofName) {
          const wake = parked(session.metadata)?.wake;
          if (
            !eligible(session) ||
            session.revert ||
            wake?.kind !== "dependency" ||
            !("id" in automation) ||
            wake.automation !== automation.id
          )
            throw new Error("Park proof cancelled before admission: no matching active hold");
        }
        if (waitAlarm(automation) && (await parking.stop(session, automation.id)))
          throw new Error("Wait alarm cancelled before prompt admission: no matching active wait");
        await aligned.prompt(sessionID);
      };
      return admitting(messageID) ? admission() : serial(sessionID, admission);
    });
    await ctx.session.hook("context", async (event) => {
      const post = (notice?: string) => {
        if (notice && event.model.providerID === "agy") event.system.push({ type: "text", text: notice });
        return posted.place(event, notice);
      };
      const apply = () =>
        serial(event.sessionID, async () => {
          const session = await asks.begin(await ctx.session.get({ sessionID: event.sessionID }));
          const notice = !session.parentID && (await parking.context(session));
          if (notice === settling) return false;
          const role = !isCollab(event.agent) && active(session);
          if (role) event.system.push({ type: "text", text: note(role) });
          if (!session.parentID) await post(notice || undefined);
          if (!session.parentID) {
            const current = await project.context(session.id);
            if (current) event.system.push({ type: "text", text: current });
          }
          if (!notice) await quota.notify(session, event);
          return true;
        });
      while (!(await apply())) {
        if (!(await nextSweep(event.sessionID, controller.signal))) {
          await serial(event.sessionID, () => post("Park proof not verified. Stay parked."));
          return;
        }
      }
    });
    const unpark = (sessionID: string, reason: "stop" | { fork?: boolean; user?: string }) =>
      serial(sessionID, async () => {
        const session = await ctx.session.get({ sessionID });
        if (session.location.directory !== ctx.location.directory) return;
        if (reason === "stop") return parking.stop(session);
        await parking.clear(session, reason);
      }).catch(fail);
    const rearm = (sessionID?: string) => {
      if (ctx.location) void parking.adopt(ctx.location, sessionID).catch(fail);
    };
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          ...events,
          "rpc.question.changed",
          "rpc.usage.updated",
          "session.inbox.enqueued",
          "session.created",
          "session.model.selected",
          "session.forked",
          "session.revert.staged",
          "session.revert.cleared",
          "session.revert.committed",
          "session.archived",
          "session.renamed",
          "session.unarchived",
          "agent.updated",
          "model.updated",
          ...terminal,
        ],
        signal: controller.signal,
      })) {
        if (event.type === "rpc.usage.updated") {
          restarts.refill.refresh();
          continue;
        }
        if (questionChange(event)) {
          if (event.location.directory === ctx.location.directory) void restarts.resume(event.data.root, event.data.id);
          continue;
        }
        asks.receive(event);
        aligned.receive(event);
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        )
          continue;
        if (event.type === "session.deleted") {
          const { sessionID } = event.data;
          restarts.refill.track(sessionID);
          restarts.cancel(sessionID);
          void serial(sessionID, () => posted.forget(sessionID));
          continue;
        }
        if (event.type === "session.metadata.updated") {
          if (restarts.refill.track(event.data.sessionID, event.data.metadata)) restarts.refill.refresh();
          restarts.cancel(event.data.sessionID);
          if (event.data.metadata.waitInput) void restarts.resume(event.data.sessionID);
        }
        if (
          offerEvent(event) ||
          event.type === "session.created" ||
          event.type === "session.revert.cleared" ||
          event.type === "session.revert.committed" ||
          event.type === "agent.updated" ||
          event.type === "model.updated"
        )
          continue;
        if (event.type === "session.model.selected") {
          const { sessionID } = event.data;
          void restarts.resume(sessionID);
          continue;
        }
        if (event.type === "session.forked") {
          void unpark(event.data.sessionID, { fork: true });
          continue;
        }
        if (
          event.type === "session.revert.staged" ||
          event.type === "session.archived" ||
          event.type === "session.renamed"
        ) {
          if (event.type !== "session.renamed" || tag(event.data.title)?.state)
            void unpark(event.data.sessionID, "stop");
          else rearm(event.data.sessionID);
          continue;
        }
        if (event.type === "session.unarchived") {
          rearm(event.data.sessionID);
          continue;
        }
        if (event.type !== "session.inbox.enqueued") {
          cancel(event.data.sessionID);
          const park = quota.settle(event);
          if (park) void serial(event.data.sessionID, () => park(parking)).catch(fail);
          continue;
        }
        const { sessionID, item } = event.data;
        if (item.type === "user" && !item.payload.metadata?.automation && !item.payload.metadata?.sessionOrigin)
          void unpark(sessionID, { user: event.data.inboxID });
      }
    })().catch(fail);
    asks.start();
    const stopProjects = project.start();
    aligned.start();
    const stopChecks = checks(ctx, store, fail).start();
    rearm();
    if (ctx.location) void restarts.adopt().catch(fail);
    void unparks.adopt().catch(fail);
    void posted.sweep(store).catch(fail);
    return () => {
      controller.abort();
      restarts.close();
      stopProjects();
      stopChecks();
      asks.close();
      aligned.close();
    };
  },
});
