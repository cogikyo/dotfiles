import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Plugin } from "@opencode/plugin/effect";
import { Goal } from "@opencode/schema/goal";
import type { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Effect, Option, Schema, Stream } from "effect";
import { reserve } from "../mail/admission.ts";
import { held, located, opened } from "../mail/store.ts";
import { barred } from "../sessions/hold.ts";
import { claude } from "../sessions/roles.ts";
import { dispatch } from "../sessions/snooze/ledger.ts";
import { checkRouting } from "../usage/guidance.ts";
import type { Child } from "../workflow/progress.ts";
import { parse } from "../workflow/parse.ts";
import { api as workflow } from "../workflow/rpc.ts";
import {
  DECIDER,
  explain,
  formatDecideContext,
  readRepo,
  turnStarters,
  type Field,
  type RepoInfo,
  type WorkflowInfo,
} from "./decide.ts";
import { readHistory, type HistoryRow } from "./history.ts";
import { count } from "./label.ts";
import { Model } from "@opencode/schema/model";
import { Fallback, format, pick, policy, restrict, routing, type Policy, type Ref, type Resolved } from "./pick.ts";
import { api, type Outcome } from "./rpc.ts";
import { admit, type Card, cardOf, checklist } from "./step.ts";

type Status = "running" | "idle" | "error" | "interrupted";
type Input = {
  agent: string;
  description: string;
  prompt: string;
  model?: string;
  fallback?: typeof Fallback.Type;
  sessionID?: Session.ID;
  background?: boolean;
  lane?: string;
  step?: number;
};

const fields = {
  model: Schema.optionalKey(Schema.String).annotate({
    description: `Preferred "providerID/modelID#variant". Required unless resuming or linked to a workflow. Linked seats are fixed by the approved card. See ${routing}.`,
  }),
  fallback: Schema.optionalKey(Fallback).annotate({
    description:
      "Quota fallback model IDs allowed from Ctrl+M, in picker order. Omit for routine work. Pass [] for user pins and councils. Workflow steps always use []. For review, check lanes for all builder models first; only allow independent alternatives. Review defaults to []. Restrictions persist on resume.",
  }),
  lane: Schema.optionalKey(Schema.String).annotate({
    description:
      "Stable name for this subagent conversation. Reusing a lane name continues the same child session; naming a running child steers it.",
  }),
  step: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "The workflow step this child carries out; links the child to that step.",
  }),
};

const inbox = "SELECT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1) AS pending";

const refills = `WITH brief AS (SELECT max(seq) AS seq FROM session_message WHERE session_id = ?1 AND type = 'user')
  SELECT brief.seq AS brief, count(*) AS n FROM brief JOIN session_message m ON m.session_id = ?1 AND m.seq > brief.seq
  WHERE m.type = 'compaction' AND m.data ->> 'reason' = 'auto' AND m.data ->> 'status' = 'completed'`;

const Closed = Schema.Struct({
  lane: Schema.optionalKey(Schema.String),
  by: Schema.Literals(["operator", "agent", "cache", "workflow"]),
  at: Schema.Number,
});
type Closed = typeof Closed.Type;

const laneOf = (session: Session.Info) =>
  typeof session.metadata?.lane === "string" ? session.metadata.lane : undefined;

const closedOf = (session: Session.Info) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Closed)(session.metadata?.closed));

const find = (list: readonly Session.Info[], key: string) =>
  list.find((session) => session.id === key) ?? list.find((session) => laneOf(session) === key);

const compactable = (messages: readonly SessionMessage.Info[]) =>
  messages.some((message) => {
    switch (message.type) {
      case "user":
      case "synthetic":
      case "skill":
      case "location-switched":
        return true;
      case "shell":
        return message.metadata?.background !== true;
      case "assistant":
        return message.content.some((part) => part.type !== "reasoning");
      default:
        return false;
    }
  });

const skip = (key: string, why: string) => Effect.succeed(`skipped ${key}: ${why}`);

const modelOf = ({ model }: { model?: Model.Ref }): Ref | undefined =>
  model && {
    providerID: model.providerID,
    id: model.id,
    variant: model.variant === "default" ? undefined : model.variant,
  };

function logLaunch(info: {
  parentSessionID: string;
  childSessionID: string | undefined;
  agent: string;
  lane: string | undefined;
  step: number | undefined;
  requested: string | undefined;
  resolved: string | undefined;
  existing: Session.Info | undefined;
  prompt: string;
}) {
  return Effect.try(() => {
    const ref = info.resolved ? Model.Ref.parse(info.resolved) : info.existing ? modelOf(info.existing) : undefined;
    return {
      parentSessionID: info.parentSessionID,
      ...(info.childSessionID ? { childSessionID: info.childSessionID } : {}),
      agent: info.agent,
      ...(info.lane ? { lane: info.lane } : {}),
      ...(info.step !== undefined ? { step: info.step } : {}),
      ...(info.requested ? { requested: info.requested } : {}),
      ...(ref ? { model: format(ref), account: ref.providerID } : {}),
      mode: info.existing || info.childSessionID ? "resume" : "new",
      promptLength: info.prompt.length,
      promptHash: createHash("sha256").update(info.prompt).digest("hex").slice(0, 12),
    };
  }).pipe(
    Effect.flatMap((payload) => Effect.logInfo("lanes: launch", payload)),
    Effect.ignore,
  );
}

const LIST_HEADER = "lane | agent | model | used | status | tokens | last | sessionID";
const LIST_MAX_BYTES = 50 * 1024;
const LIST_MAX_LINES = 2_000;
const HISTORY_PAGE_LIMIT = 50;
const TOKENS_RESERVE = "0000000000000000";

const LanesInput = Schema.Struct({
  sessionID: Schema.optionalKey(Schema.String).annotate({
    description: "Exact session ID of one tracked direct child (including closed). Pass alone.",
  }),
  all: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Include closed unlinked children (complete paged history in session ID order).",
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "Maximum rows on this page (defaults to 50 with all: true; bounded by 50 KiB / 2,000 lines).",
  }),
  cursor: Schema.optionalKey(Schema.String).annotate({
    description: "Continuation cursor from a previous lanes response.",
  }),
});
type LanesInput = typeof LanesInput.Type;

const isLanesInput = Schema.is(LanesInput);
const strictLanesInput = Schema.decodeUnknownOption(LanesInput, { onExcessProperty: "error" });

type BuiltRow = { readonly child: Session.Info; readonly lane: string; readonly mid: string; readonly end: string };

const cell = (text: string) => text.replace(/[\r\n]+/gu, " ");
const preview = (text: string, cap = 80) => (text.length <= cap ? text : `${text.slice(0, cap - 1)}…`.toWellFormed());
const byID = (a: Session.Info, b: Session.Info) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const footerBlock = (lines: readonly string[]) => (lines.length ? `\n\n${lines.join("\n")}` : "");
const rowText = (row: BuiltRow, tokens: string, lane = row.lane) => `${lane} | ${row.mid} | ${tokens} | ${row.end}`;
const formatRows = (rows: readonly BuiltRow[], sizes: Readonly<Record<string, number>> | undefined) =>
  rows.map((row) => {
    const tokens = sizes && Object.hasOwn(sizes, row.child.id) ? sizes[row.child.id] : undefined;
    return rowText(row, tokens === undefined ? "-" : count(tokens));
  });

function parseCursor(raw: string, all: boolean): string | Tool.Error {
  const prefix = all ? "a:" : "d:";
  const other = all ? "d:" : "a:";
  if (raw.startsWith(other))
    return new Tool.Error({
      message: all
        ? "lanes: cursor belongs to default view; omit all with this cursor."
        : "lanes: cursor belongs to all: true history; pass all: true with this cursor.",
    });
  const id = raw.startsWith(prefix) ? raw.slice(2) : "";
  if (!id || id.trim() !== id || /[\r\n]/u.test(id))
    return new Tool.Error({ message: "lanes: invalid cursor; start again without cursor." });
  return id;
}

function distinctValues(
  rows: readonly HistoryRow[] | undefined,
  field: (row: HistoryRow) => string | null | undefined,
  exclude?: string,
) {
  const seen = new Set<string>();
  let unknown = false;
  for (const row of rows ?? []) {
    const value = field(row);
    if (typeof value === "string" && value.trim()) {
      if (value !== exclude) seen.add(value);
    } else unknown = true;
  }
  const list = [...seen].toSorted();
  if (unknown) list.push("?");
  return list;
}

function formatAgent(child: Session.Info, rows: readonly HistoryRow[] | undefined, historyOk: boolean) {
  const current = typeof child.agent === "string" && child.agent.trim() ? child.agent : undefined;
  const extra = historyOk ? distinctValues(rows, (row) => row.agent, current) : ["?"];
  return extra.length ? `${current ?? "-"} (prior: ${extra.join(", ")})` : (current ?? "-");
}

function formatUsed(rows: readonly HistoryRow[] | undefined, historyOk: boolean) {
  if (!historyOk) return "?";
  return rows?.length ? distinctValues(rows, (row) => row.model).join(", ") : "-";
}

function omissionKind(child: Session.Info, rows: readonly HistoryRow[] | undefined, historyOk: boolean) {
  if (child.agent?.startsWith("build/")) return "build";
  let unknown = !historyOk || !child.agent?.trim();
  for (const row of rows ?? []) {
    if (typeof row.agent !== "string" || !row.agent.trim()) unknown = true;
    else if (row.agent.startsWith("build/")) return "build";
  }
  return unknown ? "unknown" : "other";
}

function countOmitted(omitted: readonly Session.Info[], historyRows: Map<string, HistoryRow[]> | undefined) {
  let builders = 0;
  let unknown = 0;
  for (const child of omitted) {
    const kind = omissionKind(child, historyRows?.get(child.id), historyRows !== undefined);
    if (kind === "build") builders++;
    else if (kind === "unknown") unknown++;
  }
  return { builders, unknown };
}

function listFooter(
  omitted: readonly Session.Info[],
  linksUnavailable: boolean,
  historyRows: Map<string, HistoryRow[]> | undefined,
) {
  const historyOk = historyRows !== undefined;
  const lines = historyOk ? [] : ["Assistant history unavailable; used models and prior agents are unknown."];
  if (!omitted.length) return linksUnavailable ? [...lines, "Workflow links unavailable."] : lines;
  const { builders, unknown } = countOmitted(omitted, historyRows);
  const details = [
    linksUnavailable && "workflow links unavailable",
    builders && `${builders} build/*`,
    unknown && `${unknown} unknown ${historyOk ? "agent" : "prior-agent"}`,
    !builders && !unknown && "none build/*",
  ].filter((part): part is string => Boolean(part));
  const label = linksUnavailable ? "closed" : "closed unlinked";
  const noun = omitted.length === 1 ? "child" : "children";
  const guide =
    builders || unknown || linksUnavailable
      ? 'Check any task-relevant closed child with lanes({ sessionID: "<id>" }) or lanes({ all: true }) before picking a reviewer; do not exclude unrelated past builders.'
      : 'Use lanes({ sessionID: "<id>" }) or lanes({ all: true }) for closed history.';
  return [...lines, `Omitted ${omitted.length} ${label} ${noun} (${details.join(", ")}).`, guide];
}

function buildRow(
  child: Session.Info,
  state: string,
  rows: readonly HistoryRow[] | undefined,
  historyOk: boolean,
): BuiltRow {
  return {
    child,
    lane: cell(laneOf(child) || closedOf(child)?.lane || "-"),
    mid: [
      cell(formatAgent(child, rows, historyOk)),
      cell(child.model ? format(child.model) : "-"),
      cell(formatUsed(rows, historyOk)),
      state,
    ].join(" | "),
    end: `${ago(child.time.updated)} | ${child.id}`,
  };
}

function continuation(more: number, all: boolean, lastID: string) {
  if (more <= 0) return undefined;
  const next = `${all ? "a" : "d"}:${lastID}`;
  const call = all ? `lanes({ all: true, cursor: "${next}" })` : `lanes({ cursor: "${next}" })`;
  return `More remaining (${more}). Continue with ${call}.`;
}

function partitionChildren(
  list: readonly Session.Info[],
  all: boolean,
  links: Readonly<Record<string, number>> | undefined,
) {
  if (all) return { visible: list, omitted: [] as Session.Info[] };
  const visible: Session.Info[] = [];
  const omitted: Session.Info[] = [];
  for (const entry of list) {
    if (!closedOf(entry) || (links !== undefined && Object.hasOwn(links, entry.id))) visible.push(entry);
    else omitted.push(entry);
  }
  return { visible, omitted };
}

function packPage(
  candidates: readonly Session.Info[],
  makeRow: (child: Session.Info) => BuiltRow,
  options: { all: boolean; limit: number; staticFooter: readonly string[] },
) {
  const { all, limit, staticFooter } = options;
  const cap = Math.min(candidates.length, limit);
  const selected: BuiltRow[] = [];
  let tableBytes = Buffer.byteLength(LIST_HEADER, "utf-8");
  let tableLines = 1;

  for (let at = 0; at < cap; at++) {
    const row = makeRow(candidates[at]);
    const rowBytes = Buffer.byteLength(rowText(row, TOKENS_RESERVE), "utf-8");
    const nextLine = continuation(candidates.length - (at + 1), all, row.child.id);
    const footer = nextLine ? [nextLine, ...staticFooter] : staticFooter;
    const extraBytes = Buffer.byteLength(footerBlock(footer), "utf-8");
    const extraLines = footer.length ? 1 + footer.length : 0;
    if (tableBytes + 1 + rowBytes + extraBytes <= LIST_MAX_BYTES && tableLines + 1 + extraLines <= LIST_MAX_LINES) {
      selected.push(row);
      tableBytes += 1 + rowBytes;
      tableLines += 1;
      continue;
    }
    if (!selected.length) {
      const short = { ...row, lane: preview(row.lane) };
      const shortBytes = Buffer.byteLength(rowText(short, TOKENS_RESERVE), "utf-8");
      if (tableBytes + 1 + shortBytes + extraBytes <= LIST_MAX_BYTES && 2 + extraLines <= LIST_MAX_LINES) {
        selected.push(short);
      } else {
        return {
          selected,
          oversized: { id: row.child.id, lane: short.lane, bytes: Buffer.byteLength(rowText(short, "-"), "utf-8") },
          footer,
        };
      }
    }
    break;
  }

  const nextLine = selected.length
    ? continuation(candidates.length - selected.length, all, selected[selected.length - 1].child.id)
    : undefined;
  return { selected, footer: nextLine ? [nextLine, ...staticFooter] : staticFooter };
}

function ago(time: DateTime.Utc) {
  const minutes = Math.round((Date.now() - DateTime.toEpochMillis(time)) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  return minutes < 1440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

export default Plugin.define({
  id: "lanes",
  effect: (ctx) =>
    Effect.gen(function* () {
      const file = located(ctx.app.channel);
      const live = new Map<string, Status>();
      const creating = new Set<string>();
      const resuming = new Set<string>();

      const status = (session: Session.Info): Status =>
        live.get(session.id) ??
        (session.outcome === "failed" ? "error" : session.outcome === "interrupted" ? "interrupted" : "idle");

      const get = (sessionID: string) =>
        ctx.session.get({ sessionID: sessionID as Session.ID }).pipe(Effect.option, Effect.map(Option.getOrUndefined));

      const keys = Effect.fn("lanes.keys")(function* (prefix: string) {
        const ids: string[] = [];
        let after: string | undefined;
        do {
          const page = yield* ctx.storage.scan({ prefix, after, limit: 1000 });
          ids.push(...page.entries.map((entry) => entry.key.slice(prefix.length)));
          after = page.next;
        } while (after);
        return ids;
      });

      const children = Effect.fn("lanes.children")(function* (parentID: string) {
        const ids = yield* keys(`child/${parentID}/`);
        const sessions = yield* Effect.forEach(ids, get, { concurrency: "unbounded" });
        return sessions.filter((session) => session !== undefined);
      });

      const tag = Effect.fn("lanes.tag")(function* (
        parentID: string,
        childID: string,
        lane: string | undefined,
        fallback: Policy,
      ) {
        yield* ctx.storage.set(`child/${parentID}/${childID}`, true);
        const child = yield* get(childID);
        if (!child) return yield* Effect.die(new Error(`lanes: cannot save routing for ${childID}.`));
        if ((!lane || laneOf(child) === lane) && isDeepStrictEqual(child.metadata?.laneFallback, fallback)) return;
        yield* ctx.session
          .update({
            sessionID: child.id,
            metadata: { ...child.metadata, ...(lane && { lane }), laneFallback: fallback },
          })
          .pipe(Effect.orDie);
      });

      const seal = Effect.fn("lanes.seal")(function* (child: Session.Info, by: Closed["by"]) {
        const lane = laneOf(child);
        const { lane: _, ...metadata } = child.metadata ?? {};
        yield* ctx.session
          .update({
            sessionID: child.id,
            metadata: { ...metadata, closed: { ...(lane ? { lane } : {}), by, at: Date.now() } },
            permissions: [...(child.permissions ?? []), { action: "*", resource: "*", effect: "deny" }],
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new Tool.Error({
                  message: `Closing ${lane ? `lane "${lane}"` : `session ${child.id}`} failed: ${error instanceof Error ? error.message : String(error)}`,
                }),
            ),
          );
      });

      const executing = (child: Session.Info) => status(child) === "running" || held(child.id, file);

      const busy = (parentID: string, child: Session.Info) => {
        const lane = laneOf(child);
        return (
          resuming.has(child.id) || executing(child) || (lane !== undefined && creating.has(`${parentID}/${lane}`))
        );
      };

      const close = Effect.fn("lanes.close")(function* (parentID: string, names: readonly string[], by: Closed["by"]) {
        const list = yield* children(parentID);
        const outcomes: Outcome[] = [];
        const sealed = new Set<string>();
        for (const key of new Set(names.map((name) => name.trim()).filter(Boolean))) {
          const child = find(list, key);
          const closed = child
            ? sealed.has(child.id) || closedOf(child) !== undefined
            : list.some((session) => closedOf(session)?.lane === key);
          if (!child || closed) {
            outcomes.push({ lane: key, skipped: closed ? "already closed" : "missing" });
            continue;
          }
          if (busy(parentID, child)) {
            outcomes.push({ lane: key, skipped: "running" });
            continue;
          }
          yield* seal(child, by);
          sealed.add(child.id);
          outcomes.push({ lane: key });
        }
        return outcomes;
      });

      const queued = (sessionID: string) => {
        try {
          const pending = opened(file, (db) => db.query<{ pending: number }, [string]>(inbox).get(sessionID)?.pending);
          return pending === 0 ? undefined : "pending input";
        } catch {
          return "inbox unreadable";
        }
      };

      const blocked = (parentID: string, child: Session.Info) =>
        closedOf(child) ? "closed" : busy(parentID, child) ? "running" : queued(child.id);

      const shrink = (parentID: string, key: string, child: Session.Info) =>
        Effect.gen(function* () {
          if (!compactable(yield* ctx.session.context({ sessionID: child.id })))
            return `skipped ${key}: nothing to compact`;
          const current = yield* get(child.id);
          const why = current ? blocked(parentID, current) : "missing";
          if (why) return `skipped ${key}: ${why}`;
          const admitted = yield* ctx.session.compact({ sessionID: child.id, delivery: "queue" });
          yield* ctx.session.wait({ sessionID: child.id });
          const marker = (yield* ctx.session.context({ sessionID: child.id })).find(
            (message) => message.id === admitted.id,
          );
          if (marker?.type !== "compaction" || marker.status === "running")
            return `failed ${key}: compaction did not complete`;
          return marker.status === "completed" ? `compacted ${key}` : `failed ${key}: ${marker.error.message}`;
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(`failed ${key}: ${error instanceof Error ? error.message : String(error)}`),
          ),
        );

      const compact = Effect.fn("lanes.compact")(function* (parentID: string, names: readonly string[]) {
        const list = yield* children(parentID);
        const runs: Effect.Effect<string>[] = [];
        const seen = new Set<string>();
        for (const key of names.map((name) => name.trim()).filter(Boolean)) {
          const child = find(list, key);
          const twice = seen.has(key) || (child !== undefined && seen.has(child.id));
          seen.add(key);
          if (child) seen.add(child.id);
          if (twice) {
            runs.push(skip(key, "listed twice"));
            continue;
          }
          if (!child) {
            runs.push(skip(key, list.some((session) => closedOf(session)?.lane === key) ? "closed" : "missing"));
            continue;
          }
          const why = blocked(parentID, child);
          runs.push(why ? skip(key, why) : shrink(parentID, key, child));
        }
        return yield* Effect.all(runs, { concurrency: "unbounded" });
      });

      const retire = (childID: string) =>
        Effect.gen(function* () {
          const key = `retire/${childID}`;
          // Register retirement before reading the child, or a settle event can miss the request and leave it open.
          yield* ctx.storage.set(key, true);
          const child = yield* get(childID);
          const [outcome] = child?.parentID ? yield* close(child.parentID, [child.id], "workflow") : [];
          if (outcome?.skipped !== "running") yield* ctx.storage.remove(key);
        }).pipe(
          Effect.catchCause((cause) => Effect.logError(`lanes: closing ${childID} at workflow end failed`, cause)),
        );

      const looping = Effect.fn("lanes.looping")(function* (childID: string) {
        const child = yield* get(childID);
        if (!child?.parentID || child.agent?.startsWith("build/")) return;
        const { brief, n } = opened(file, (db) =>
          db.query<{ brief: number; n: number }, [string]>(refills).get(childID),
        ) ?? { brief: 0, n: 0 };
        if (n < 2) return;
        const { parentID } = child;
        const name = laneOf(child) ?? child.title;
        const notice = {
          // One ID per brief, so the host keeps only the first notice.
          id: SessionMessage.ID.make(`msg_loop_${childID.slice(4)}_${brief}`),
          sessionID: parentID,
          description: `${name} may be looping`,
          text: `${name} (${child.agent}, ${childID}) has filled its context twice on one brief without reporting, so it may be looping. Read its last steps, and if it is, steer it to report what it has. Don't hold other lanes' proven findings for it.`,
          metadata: { source: "lanes", state: "looping", childID },
        };
        yield* Effect.acquireUseRelease(
          Effect.sync(() => reserve(file, parentID)),
          (release) => (release ? ctx.session.synthetic(notice).pipe(Effect.asVoid) : Effect.void),
          (release) => Effect.sync(() => release?.()),
        );
      });

      const watched = [
        "session.compaction.ended",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
      ] as const;
      yield* ctx.event.subscribe({ types: watched }).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type === "session.compaction.ended") {
              if (event.data.reason === "auto" && event.location?.directory === ctx.location.directory)
                yield* looping(event.data.sessionID).pipe(Effect.catchCause(Effect.logError));
              return;
            }
            if (event.type === "session.execution.started") live.set(event.data.sessionID, "running");
            if (event.type === "session.execution.succeeded") live.set(event.data.sessionID, "idle");
            if (event.type === "session.execution.failed") live.set(event.data.sessionID, "error");
            if (event.type === "session.execution.interrupted") live.set(event.data.sessionID, "interrupted");
            const settled =
              event.type === "session.execution.succeeded" ||
              event.type === "session.execution.failed" ||
              event.type === "session.execution.interrupted";
            if (settled && (yield* ctx.storage.get(`retire/${event.data.sessionID}`)) !== undefined)
              yield* retire(event.data.sessionID);
          }),
        ),
        Effect.tapCause(Effect.logError),
        Effect.ignore,
        Effect.forkScoped,
      );

      yield* ctx
        .rpc(workflow)
        .events.subscribe("changed")
        .pipe(
          Stream.runForEach(({ data }) => Effect.forEach(Object.keys(data.ended ?? {}), retire, { discard: true })),
          Effect.tapCause(Effect.logError),
          Effect.ignore,
          Effect.forkScoped,
        );

      yield* keys("retire/").pipe(
        Effect.flatMap((ids) => Effect.forEach(ids, retire, { discard: true })),
        Effect.tapCause(Effect.logError),
        Effect.ignore,
        Effect.forkScoped,
      );

      yield* ctx.rpc
        .register(api, {
          close: ({ sessionID, lanes }) => close(sessionID, lanes, "operator").pipe(Effect.orDie),
        })
        .pipe(Effect.orDie);

      const anchored = (childID: string) =>
        ctx.storage
          .get(`anchor/${childID}`)
          .pipe(Effect.map((value) => (typeof value === "string" ? Model.Ref.parse(value) : undefined)));

      const bound = Effect.fn("lanes.bound")(function* (child: Session.Info) {
        const set = modelOf(child);
        if (set) return set;
        const messages = yield* ctx.session
          .context({ sessionID: child.id })
          .pipe(Effect.orElseSucceed((): readonly SessionMessage.Info[] => []));
        const reply = messages.findLast((message) => message.type === "assistant");
        return reply?.type === "assistant" ? modelOf(reply) : undefined;
      });

      const resolve = Effect.fn("lanes.resolve")(function* (
        input: Input,
        { existing, running }: { existing?: Session.Info; running: boolean },
        card: Card | undefined,
        parentID: string,
      ): Effect.fn.Return<Resolved, Tool.Error> {
        const { data } = yield* ctx.model
          .list({ types: ["chat"] })
          .pipe(Effect.mapError(() => new Tool.Error({ message: "lanes: listing models failed; retry the launch." })));
        const resume = existing && {
          current: yield* bound(existing),
          stored: yield* anchored(existing.id),
          running,
          pinned: existing.metadata?.pinned === true,
        };
        if (card) {
          if (
            (input.model !== undefined && input.model !== card.token) ||
            input.fallback?.length ||
            (existing && !existing.model) ||
            (running && !isDeepStrictEqual(existing?.metadata?.laneFallback, []))
          )
            return yield* new Tool.Error({
              message: `Step ${card.step} requires ${card.token} without fallback. ${card.pinned ? "Only the user can replace this pick." : "Change seats with workflow({ change })."}`,
            });
          const pinned = yield* Effect.promise(() =>
            pick({ card, model: resume && card.token, resume, fallback: [] }, data),
          );
          if ("error" in pinned) return yield* new Tool.Error({ message: pinned.error });
          return pinned;
        }
        const saved = existing?.metadata?.laneFallback;
        const requested =
          existing && existing.agent !== input.agent && input.agent.startsWith("review/")
            ? (input.fallback ?? [])
            : input.fallback;
        const allowed = saved === undefined ? requested : policy(saved, requested);
        const fallback = yield* Effect.tryPromise((signal) =>
          restrict(file, parentID, input.agent, allowed, signal),
        ).pipe(
          Effect.tapError((error) => Effect.logError("lanes: builder history failed", error)),
          Effect.mapError(
            () =>
              new Tool.Error({
                message: "lanes: builder history could not be read; retry the launch.",
              }),
          ),
        );
        const picked = yield* Effect.promise(() => pick({ model: input.model, resume, fallback }, data));
        if ("error" in picked) return yield* new Tool.Error({ message: picked.error });
        return picked;
      });

      const active = (child: Session.Info) => executing(child) || !!queued(child.id);

      const checkResume = Effect.fn("lanes.checkResume")(function* (existing: Session.Info, running: boolean) {
        const fresh = yield* get(existing.id);
        if (
          !fresh ||
          fresh.agent !== existing.agent ||
          closedOf(fresh) ||
          active(fresh) !== running ||
          !isDeepStrictEqual(fresh.model, existing.model) ||
          !isDeepStrictEqual(fresh.metadata, existing.metadata) ||
          (!running && fresh.outcome !== existing.outcome)
        )
          return yield* new Tool.Error({ message: `Lane ${existing.id} changed while resuming; check lanes first.` });
      });

      const flowOf = (sessionID: string) =>
        ctx
          .rpc(workflow)
          .state({ sessionID })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logError("lanes: workflow state failed", cause).pipe(Effect.as(undefined)),
            ),
          );

      const top = Effect.fn("lanes.top")(function* (sessionID: string) {
        let session = yield* get(sessionID);
        while (session?.parentID) session = yield* get(session.parentID);
        return session;
      });

      const gate = Effect.fn("lanes.gate")(function* (
        parentID: string,
        { agent, step: n, lane }: Input,
        existing: Session.Info | undefined,
        running: boolean,
      ) {
        const build = agent.startsWith("build/");
        if (n === undefined && !build && !existing && !lane) return {};
        const state = yield* flowOf(parentID);
        if (!state && (existing || n !== undefined))
          return yield* new Tool.Error({ message: "Cannot verify workflow links. Retry before launching." });
        const flow = state?.flow;
        const linked = existing ? flow?.links[existing.id] : undefined;
        const step = n ?? linked;
        const name = lane?.trim() || (existing && laneOf(existing));
        if (
          step === undefined &&
          name &&
          flow &&
          parse(flow.source).steps.some(({ owner }) => owner.kind === "lane" && owner.lane === name)
        )
          return yield* new Tool.Error({ message: `Lane "${name}" belongs to a workflow. Supply its approved step.` });
        if (step === undefined)
          return build && flow
            ? { nudge: "lanes: a workflow is active; does this work belong on a `step`, or in a `change` to the plan?" }
            : {};
        const root = yield* top(parentID);
        if (!root) return yield* new Tool.Error({ message: "Cannot read the root session. Retry before launching." });
        const verdict = admit(state, step, linked === step, barred(file, root));
        if ("error" in verdict) return yield* new Tool.Error({ message: verdict.error });
        const { owner } = verdict.step;
        const card = cardOf(verdict.step, flow);
        if (
          !flow ||
          !card ||
          owner.kind !== "lane" ||
          agent !== `${owner.role}/${owner.scope}` ||
          owner.lane !== name ||
          (existing && (existing.agent !== agent || laneOf(existing) !== name))
        )
          return yield* new Tool.Error({
            message: `Use step ${step}'s own agent and lane, or change the plan first.`,
          });
        return {
          brief: linked === step ? undefined : checklist(verdict.step),
          target: { step, rev: flow.rev, ...(flow.approval && { approval: flow.approval }) },
          steering: running && linked === step,
          card,
          step,
          approvedLane: name,
        };
      });

      const capture = <A>(effect: Effect.Effect<A, unknown>, timeoutMS = 3000): Effect.Effect<Field<A>> =>
        effect.pipe(
          Effect.timeoutOption(timeoutMS),
          Effect.map((found): Field<A> =>
            Option.isSome(found)
              ? { ok: true, value: found.value }
              : { ok: false, reason: `timed out after ${timeoutMS / 1000}s` },
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.succeed<Field<A>>({ ok: false, reason: explain(Cause.squash(cause)) }),
          ),
        );

      const decide = Effect.fn("lanes.decide")(function* (sessionID: Session.ID) {
        const goalTask = capture(ctx.rpc(Goal.Definition).get({ sessionID }));
        const workflowTask: Effect.Effect<Field<WorkflowInfo>> = capture(
          Effect.gen(function* () {
            const state = yield* flowOf(sessionID);
            if (!state) return yield* Effect.fail(new Error("workflow state lookup failed"));
            const flow = state.flow;
            if (!flow) return {};
            const entries = yield* Effect.forEach(
              Object.keys(flow.links),
              (id) =>
                get(id).pipe(
                  Effect.flatMap((child) =>
                    Effect.try((): readonly [string, Child] | undefined => {
                      if (!child) return undefined;
                      const running = busy(sessionID, child);
                      if (!running && !child.outcome) return undefined;
                      return [id, { lane: running ? "running" : "idle", name: laneOf(child) }];
                    }),
                  ),
                ),
              { concurrency: "unbounded" },
            );
            return { flow, lanes: Object.fromEntries(entries.filter((entry) => entry !== undefined)) };
          }),
        );
        const repoTask: Effect.Effect<Field<RepoInfo>> = capture(
          Effect.gen(function* () {
            const parent = yield* get(sessionID);
            if (!parent) return yield* Effect.fail(new Error("parent session not found"));
            const result = yield* Effect.promise(() => readRepo(parent.location.directory));
            return result.ok ? result.value : yield* Effect.fail(new Error(result.reason));
          }),
        );
        const startersTask = capture(ctx.session.context({ sessionID }).pipe(Effect.map(turnStarters)));
        const [goal, flow, repo, starters] = yield* Effect.all([goalTask, workflowTask, repoTask, startersTask], {
          concurrency: "unbounded",
        });
        return formatDecideContext({ parentSessionID: sessionID, goal, workflow: flow, repo, starters });
      });

      const run = Effect.fn("lanes.subagent")(function* (
        execute: Tool.Info["execute"],
        raw: Input,
        context: Tool.Context,
      ) {
        const { lane: named, step: _step, fallback: _, ...input } = raw;
        const lane = named?.trim() || undefined;
        const key = `${context.sessionID}/${lane}`;
        if (lane && creating.has(key))
          return yield* new Tool.Error({
            message: `Lane "${lane}" is still starting; name it again once it has started.`,
          });
        if (lane) creating.add(key);
        let claimed: string | undefined;

        return yield* Effect.gen(function* () {
          const found = lane ? (yield* children(context.sessionID)).find((child) => laneOf(child) === lane) : undefined;
          if (found && input.sessionID && input.sessionID !== found.id)
            return yield* new Tool.Error({
              message: `Lane "${lane}" is session ${found.id}, not ${input.sessionID}; pass one of lane or sessionID.`,
            });
          const sessionID = input.sessionID ?? found?.id;
          const existing = found ?? (sessionID ? yield* get(sessionID) : undefined);
          if (sessionID && (!existing || existing.parentID !== context.sessionID))
            return yield* new Tool.Error({ message: `Session ${sessionID} is not a child of this session.` });
          const closed = existing && closedOf(existing);
          if (closed)
            return yield* new Tool.Error({
              message: `Session ${existing.id} is ${closed.lane ? `closed lane "${closed.lane}"` : "closed"} and cannot resume; start a fresh lane by name instead.`,
            });
          if (existing) {
            if (resuming.has(existing.id))
              return yield* new Tool.Error({ message: `Lane ${existing.id} is already resuming.` });
            claimed = existing.id;
            resuming.add(claimed);
          }
          const running = existing !== undefined && active(existing);
          if (running && (existing.agent !== input.agent || raw.fallback))
            return yield* new Tool.Error({
              message: "lanes: steer a running lane without changing its agent or fallback.",
            });
          const { brief, target, steering, nudge, card, step, approvedLane } = yield* gate(
            context.sessionID,
            raw,
            existing,
            running,
          );
          const starts = (target && !steering) || (existing ? !executing(existing) : raw.agent.startsWith("build/"));
          const needsAdmission = () => starts || (existing && !executing(existing));
          const admitProject = () =>
            Effect.try({
              try: () => dispatch(file, context.sessionID),
              catch: (error) => new Tool.Error({ message: explain(error) }),
            });
          const generation = starts ? yield* admitProject() : undefined;
          if (!existing && !card) {
            const { reconsider } = yield* Effect.promise(() => checkRouting(context.sessionID, { agent: input.agent }));
            if (reconsider) return yield* new Tool.Error({ message: reconsider });
          }
          const {
            model,
            note: picked,
            anchor,
            fallback,
          } = yield* resolve(raw, { existing, running }, card, context.sessionID);
          yield* logLaunch({
            parentSessionID: context.sessionID,
            childSessionID: sessionID,
            agent: input.agent,
            lane,
            step,
            requested: input.model ?? (existing ? undefined : card?.token),
            resolved: model,
            existing,
            prompt: input.prompt,
          });
          const note = [picked, nudge].filter(Boolean).join("\n") || undefined;
          const { model: _model, ...rest } = input;
          const injected = input.agent === DECIDER ? yield* decide(context.sessionID) : undefined;
          const suffix = [brief, injected].filter((part): part is string => Boolean(part));
          const override =
            !existing || existing.agent !== input.agent || !existing.model || format(modelOf(existing)!) !== model;
          if (existing) yield* checkResume(existing, running);
          const call = {
            ...rest,
            ...(suffix.length ? { prompt: [rest.prompt, ...suffix].join("\n\n") } : {}),
            ...(sessionID ? { sessionID } : {}),
            ...(!running && override ? { model } : {}),
          };

          let tagged = false;
          const progress = (update: Tool.Metadata) =>
            Effect.gen(function* () {
              if (!tagged && typeof update.sessionID === "string") {
                tagged = true;
                if (!claimed) {
                  claimed = update.sessionID;
                  resuming.add(claimed);
                }
                if (!running) yield* tag(context.sessionID, update.sessionID, lane, fallback);
                if (anchor) yield* ctx.storage.set(`anchor/${update.sessionID}`, format(anchor));
                let pin: { sessionID: string; providerID: string } | undefined;
                if (target) {
                  const child = yield* get(update.sessionID);
                  if (
                    !child ||
                    child.parentID !== context.sessionID ||
                    child.agent !== input.agent ||
                    laneOf(child) !== approvedLane ||
                    closedOf(child) ||
                    !child.model ||
                    format(modelOf(child)!) !== model ||
                    !isDeepStrictEqual(child.metadata?.laneFallback, [])
                  )
                    return yield* Effect.die(
                      new Error("The approved workflow seat could not be verified before launch."),
                    );
                  if (card?.pinned && card.token === model && claude.has(child.model.providerID)) {
                    pin = { sessionID: child.id, providerID: child.model.providerID };
                    if (running && !isDeepStrictEqual(child.metadata?.workflowAccount, pin))
                      return yield* Effect.die(new Error("Cannot pin an account on a running lane."));
                  }
                  const rpc = ctx.rpc(workflow);
                  const { flow } = yield* (
                    steering ? rpc.state({ sessionID: child.id }) : rpc.link({ sessionID: child.id, ...target })
                  ).pipe(Effect.orDie);
                  if (
                    !flow ||
                    flow.approval !== target.approval ||
                    flow.rev !== target.rev ||
                    flow.links[child.id] !== target.step ||
                    (pin && !flow.pins?.includes(target.step))
                  )
                    return yield* Effect.die(new Error("The workflow changed before launch. Check workflow status."));
                }
                if (!running && (pin || existing?.metadata?.workflowAccount)) {
                  const child = yield* get(update.sessionID);
                  if (!child || (pin && (!child.model || format(modelOf(child)!) !== model)))
                    return yield* Effect.die(new Error("Cannot verify the workflow account."));
                  const { workflowAccount, ...metadata } = child.metadata ?? {};
                  if (!isDeepStrictEqual(workflowAccount, pin))
                    yield* ctx.session
                      .update({ sessionID: child.id, metadata: { ...metadata, ...(pin && { workflowAccount: pin }) } })
                      .pipe(Effect.orDie);
                }
              }
              if (needsAdmission() && generation !== (yield* admitProject().pipe(Effect.orDie)))
                return yield* Effect.die(new Error("Project hold changed before launch. Recheck the work."));
              yield* context.progress(update);
            });

          if (needsAdmission() && generation !== (yield* admitProject()))
            return yield* new Tool.Error({ message: "Project hold changed before launch. Recheck the work." });
          const result = yield* execute(call, { ...context, progress }).pipe(
            Effect.catchDefect((error) =>
              target || starts
                ? Effect.fail(new Tool.Error({ message: `Workflow launch stopped: ${explain(error)}` }))
                : Effect.die(error),
            ),
            Effect.mapError((error) =>
              note === undefined
                ? error
                : new Tool.Error({
                    message: `${error.message}\n\n${note}`,
                    error: error.error,
                    metadata: error.metadata,
                  }),
            ),
          );
          return {
            ...result,
            content:
              note === undefined
                ? result.content
                : typeof result.content === "string"
                  ? `${result.content}\n\n${note}`
                  : [...(result.content ?? []), { type: "text" as const, text: note }],
            metadata: { ...result.metadata, ...(lane ? { lane } : {}) },
          };
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (claimed) resuming.delete(claimed);
              if (lane) creating.delete(key);
            }),
          ),
        );
      });

      const readEvidence = (parentID: string, sizeIDs: readonly string[]) =>
        Effect.tryPromise((signal) => readHistory(file, parentID, sizeIDs, signal)).pipe(
          Effect.map(({ rows, sizes }) => ({
            historyRows: Map.groupBy(rows, (row) => row.sessionID),
            sizes,
          })),
          Effect.catch((error) => Effect.logError("lanes: assistant history failed", error).pipe(Effect.as(undefined))),
        );

      const rowFor =
        (links: Readonly<Record<string, number>> | undefined, historyRows: Map<string, HistoryRow[]> | undefined) =>
        (child: Session.Info) => {
          const step = links && Object.hasOwn(links, child.id) ? links[child.id] : undefined;
          const base = closedOf(child) ? "closed" : status(child);
          return buildRow(
            child,
            step === undefined ? base : `${base} (step ${step})`,
            historyRows?.get(child.id),
            historyRows !== undefined,
          );
        };

      const lookupLane = Effect.fn("lanes.lookup")(function* (parentID: string, input: LanesInput) {
        const id = input.sessionID!.trim();
        if (!id) return yield* new Tool.Error({ message: "lanes: sessionID must be non-empty." });
        if (input.all !== undefined || input.cursor !== undefined || input.limit !== undefined)
          return yield* new Tool.Error({ message: "lanes: pass sessionID alone without all, cursor, or limit." });
        const tracked = !id.includes("/") && (yield* ctx.storage.get(`child/${parentID}/${id}`)) !== undefined;
        const found = tracked ? yield* get(id) : undefined;
        const child = found?.parentID === parentID && found.id !== parentID ? found : undefined;
        if (!child)
          return {
            content:
              "Tracked direct child not found. Pass an exact child sessionID (not a lane name); use lanes({}) or lanes({ all: true }) to list tracked direct children.",
          };
        const [state, evidence] = yield* Effect.all([flowOf(parentID), readEvidence(parentID, [child.id])], {
          concurrency: "unbounded",
        });
        const historyRows = evidence?.historyRows;
        const row = rowFor(state?.flow?.links, historyRows)(child);
        const [line] = formatRows([row], evidence?.sizes);
        const footer = footerBlock(listFooter([], state === undefined, historyRows));
        const full = `${LIST_HEADER}\n${line}${footer}`;
        if (Buffer.byteLength(full, "utf-8") <= LIST_MAX_BYTES) return { content: full };
        const trimmed = `${LIST_HEADER}\n${preview(row.lane)}${line.slice(row.lane.length)}${footer}`;
        const bytes = Buffer.byteLength(trimmed, "utf-8");
        if (bytes <= LIST_MAX_BYTES) return { content: trimmed };
        return {
          content: `Warning: row for ${child.id} exceeds the host 50 KiB output limit (${bytes} bytes); the host may save and truncate the middle, so read the full saved output before choosing a reviewer.\n\n${trimmed}`,
        };
      });

      const listLanes = Effect.fn("lanes.list")(function* (input: LanesInput, context: Tool.Context) {
        const parentID = context.sessionID;
        if (input.sessionID !== undefined) return yield* lookupLane(parentID, input);
        const all = input.all === true;
        const after = input.cursor === undefined ? undefined : parseCursor(input.cursor, all);
        if (after instanceof Tool.Error) return yield* after;
        const list = yield* children(parentID);
        if (!list.length) return { content: "No subagent children." };
        const state = yield* flowOf(parentID);
        const links = state?.flow?.links;
        const { visible, omitted } = partitionChildren(list, all, links);
        const ordered = visible.toSorted(byID);
        const candidates = after === undefined ? ordered : ordered.filter((entry) => entry.id > after);
        const limit = input.limit ?? (all ? HISTORY_PAGE_LIMIT : candidates.length);
        const sizeIDs = candidates.slice(0, Math.min(limit, LIST_MAX_LINES)).map((entry) => entry.id);
        const evidence = yield* readEvidence(parentID, sizeIDs);
        const historyRows = evidence?.historyRows;
        const staticFooter = listFooter(omitted, state === undefined, historyRows);
        if (!visible.length) {
          const lead =
            state === undefined ? "No open children (workflow links unavailable)." : "No open or linked children.";
          return { content: `${lead}${footerBlock(staticFooter)}` };
        }
        if (!candidates.length)
          return { content: `No more matching children after cursor.${footerBlock(staticFooter)}` };
        const packed = packPage(candidates, rowFor(links, historyRows), { all, limit, staticFooter });
        if (packed.oversized) {
          const { id, lane, bytes } = packed.oversized;
          return {
            content: `Child ${id} (${lane}) exceeds the 50 KiB page limit (${bytes} bytes) and was not truncated here so model history is not dropped. Inspect it with lanes({ sessionID: "${id}" }) and read the full saved output if the host spills it.${footerBlock(packed.footer)}`,
          };
        }
        const rendered = formatRows(packed.selected, evidence?.sizes);
        return { content: `${[LIST_HEADER, ...rendered].join("\n")}${footerBlock(packed.footer)}` };
      });

      if (typeof ctx.tool.hook === "function")
        yield* ctx.tool.hook("execute.before", ({ tool, input }) =>
          tool !== "lanes" || !isLanesInput(input) || Option.isSome(strictLanesInput(input))
            ? Effect.void
            : new Tool.Error({ message: "lanes: unknown field; accepted fields are sessionID, all, limit, cursor." }),
        );

      yield* ctx.tool.transform((editor) => {
        editor.update("subagent", (tool) => {
          const execute = tool.execute;
          const input = tool.input as unknown as Schema.Struct<Schema.Struct.Fields>;
          tool.input = Schema.Struct({
            ...input.fields,
            ...fields,
          });
          tool.execute = (raw, context) => run(execute, raw as Input, context);
        });

        editor.add({
          name: "lanes",
          description:
            "List tracked direct children in session ID order with current model, prior agents, and assistant model IDs (used). Defaults to open and linked children; pass sessionID for one child, or all: true (with optional limit and cursor) for paged history.",
          input: LanesInput,
          options: { codemode: false },
          execute: (input, context) => listLanes(input, context),
        });

        editor.add({
          name: "lanes_compact",
          description:
            "Compact idle subagent children under this session and wait for each summary; running and closed children are skipped. Pass lane names, or session IDs for unnamed children. The child is not prompted afterward; naming the lane again resumes it from the summary.",
          input: Schema.Struct({
            lanes: Schema.Array(Schema.String).annotate({ description: "Lane names or child session IDs to compact." }),
          }),
          options: { codemode: false },
          execute: (input, context) =>
            compact(context.sessionID, input.lanes).pipe(
              Effect.map((lines) => ({ content: lines.join("\n") || "No lane names or session IDs given." })),
            ),
        });

        editor.add({
          name: "lanes_close",
          description:
            "Close subagent children under this session so they cannot resume; running children are skipped. Pass lane names, or session IDs for unnamed children. Naming a closed lane again starts a fresh child.",
          input: Schema.Struct({
            lanes: Schema.Array(Schema.String).annotate({ description: "Lane names or child session IDs to close." }),
          }),
          options: { codemode: false },
          execute: (input, context) =>
            close(context.sessionID, input.lanes, "agent").pipe(
              Effect.map((outcomes) => ({
                content:
                  outcomes
                    .map(({ lane, skipped }) => (skipped ? `skipped ${lane}: ${skipped}` : `closed ${lane}`))
                    .join("\n") || "No lane names or session IDs given.",
              })),
            ),
        });
      });
    }),
});
