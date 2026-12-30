import type { Plugin } from "@opencode/plugin";
import { Effect, Schema } from "effect";
import { recorded, type Stored } from "../done/outcome.ts";
import { parse } from "../workflow/parse.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { ready, settled, type Flow } from "../workflow/state.ts";
import { requests } from "./handoff.ts";
import type { Episode, Member, Scanned } from "./idle.ts";
import { coverage, named, pending, read, reconcile, unlisted, type Asked, type Read } from "./ledger.ts";

export type Shaped = Omit<Scanned, "updated"> & { updated: string };

const SCOPED = 32;
type Ref = { sessionID: string; metadata?: Readonly<Record<string, unknown>> };
type Live = { forms: readonly Ref[]; permissions: number } | "unloaded" | "failed";
export type Found = { live: Live[]; flow: Flow | undefined | null; outcome?: Stored | "failed"; ledger: Read };

const call = Schema.is(Schema.Struct({ messageID: Schema.String, id: Schema.String }));
const open = (episode?: Episode) => episode?.state === "open" || episode?.state === "queued";
const message = (episode: Episode) => episode.ref.split("#")[0];
const unchecked = new Set(["not loaded", "ledger partial"]);
const flags = [
  ["aside", "set aside"],
  ["frozen", "session hold"],
  ["halted", "stopped by Cullyn"],
  ["proposal", "park proposal"],
  ["stopped", "safety stop"],
] as const;

function kind(episode: Episode) {
  if (episode.tool === "done" || episode.tool === "publish" || episode.tool === "workflow") return episode.tool;
  return episode.tool === "question" || episode.tool === "finished" ? "question" : undefined;
}

export async function look({ id, directory, workspace }: Member): Promise<Live> {
  try {
    return (await requests({ directory, workspaceID: workspace }, id)) ?? "unloaded";
  } catch {
    return "failed";
  }
}

export function formRef({ sessionID, metadata }: Ref): Ref {
  const tool = metadata?.tool;
  if (!call(tool)) return { sessionID };
  return { sessionID, metadata: { kind: metadata?.kind, tool: { messageID: tool.messageID, id: tool.id } } };
}

function owns(form: Ref, row: Shaped, episode: Episode) {
  const tool = form.metadata?.tool;
  return (
    form.sessionID === row.id &&
    form.metadata?.kind === kind(episode) &&
    call(tool) &&
    tool.messageID === message(episode) &&
    tool.id === episode.call
  );
}

function label(form: Ref, row: Shaped) {
  const shown = form.metadata?.kind;
  if (shown === "park" || shown === "publish" || shown === "workflow") return shown;
  if (shown !== "done") return "question";
  return row.finish && owns(form, row, row.finish) ? "done" : "unmatched done";
}

function resolve(episode: Episode | undefined, row: Shaped, { live, outcome }: Found): Episode | undefined {
  if (!episode || !open(episode)) return episode;
  const root = live[row.members.findIndex((member) => member.id === row.id)];
  if (typeof root === "object" && root.forms.some((form) => owns(form, row, episode)))
    return { ...episode, state: "pending" };
  if (episode.tool === "done" && typeof outcome === "object") {
    if (outcome.state === "keep") return { ...episode, state: "held", detail: "keep" };
    return { ...episode, state: "withdrawn", detail: outcome.cause ?? "unrecognized" };
  }
  return episode.state === "queued" ? episode : { ...episode, state: "ambiguous" };
}

function plan(flow: Found["flow"]) {
  if (flow === null) return { reasons: [], you: false, gaps: ["workflow unreadable"] };
  if (!flow) return { reasons: [], you: false, gaps: [] };
  const { steps, errors } = parse(flow.source);
  if (errors.length) return { reasons: [], you: false, gaps: ["workflow unreadable"] };
  const finished = steps.filter(({ n }) => settled(flow, n)).length;
  const next = new Set(ready(flow, steps));
  const you = flow.status === "active" && steps.some((step) => step.owner.kind === "you" && next.has(step.n));
  const progress = finished < steps.length ? [`workflow ${finished}/${steps.length}`] : [];
  return { reasons: you ? [...progress, "workflow you"] : progress, you, gaps: [] };
}

type Verdict = {
  waiting: boolean;
  gaps: readonly string[];
  finish?: Episode;
  hold?: Episode;
  questions: readonly Asked[];
};

export const working = (row: Shaped) => row.activity.length > 0 && !(row.queued && (row.park || row.aside));

function status(row: Shaped, { waiting, gaps, finish, hold, questions }: Verdict) {
  if (row.halted) return "held";
  if (working(row)) return "active";
  if (waiting) return "waiting";
  if (gaps.some((gap) => !unchecked.has(gap))) return "unknown";
  if (row.park) return "parked";
  if (row.aside || row.frozen || [finish, hold, ...questions].some((item) => item?.state === "held")) return "held";
  if ((finish && finish.state !== "answered") || hold || questions.some(({ state }) => state !== "open"))
    return "unresolved";
  return gaps.length ? "unknown" : "quiet";
}

export function judge(row: Shaped, found: Found) {
  const { live } = found;
  const finish = resolve(row.finish, row, found);
  const hold = resolve(row.hold, row, found);
  const work = plan(found.flow);
  const ledger = reconcile(row, found.ledger);
  const asking = ledger.questions.filter(({ state }) => state === "open");
  const forms = live.flatMap((result) => (typeof result === "object" ? result.forms : []));
  const permissions = live.reduce((sum, result) => sum + (typeof result === "object" ? result.permissions : 0), 0);
  const reasons = [
    ...row.activity,
    ...(row.park ? [`park ${row.park}`] : []),
    ...flags.flatMap(([flag, reason]) => (row[flag] ? [reason] : [])),
    ...row.notes,
    ...new Set(forms.map((form) => `form ${label(form, row)}`)),
    ...(permissions ? ["permission"] : []),
    ...new Set(asking.map(named)),
    ...work.reasons,
  ];
  const gaps = [
    ...row.gaps,
    ...(live.includes("failed") ? ["live check failed"] : []),
    ...(live.includes("unloaded") ? ["not loaded"] : []),
    ...work.gaps,
    ...(found.outcome === "failed" ? ["outcomes unreadable"] : []),
    ...ledger.gaps,
  ];
  const waiting =
    forms.length > 0 || permissions > 0 || row.proposal || row.stopped || work.you || asking.some(pending);
  return {
    id: row.id,
    title: row.title,
    directory: row.directory,
    updated: row.updated,
    ...(row.idle !== undefined && { idle: new Date(row.idle).toISOString() }),
    role: row.role,
    status: status(row, { waiting, gaps, finish, hold, questions: ledger.questions }),
    reasons,
    gaps,
    ...(finish && { finish }),
    ...(hold && { hold }),
    questions: ledger.questions,
  };
}

export function doneRef({ id, finish }: Shaped) {
  if (finish?.tool === "done" && open(finish) && finish.call)
    return { sessionID: id, messageID: message(finish), callID: finish.call };
}

async function gather(ctx: Plugin.Context, row: Shaped, all: Read, scoped: boolean): Promise<Found> {
  const ref = doneRef(row);
  const [live, flow, outcome, ledger] = await Promise.all([
    Promise.all(row.members.map(look)),
    ctx
      .rpc(workflow)
      .state({ sessionID: row.id })
      .then(
        (state) => state.flow,
        () => null,
      ),
    ref && recorded(ctx.app.channel, ref).catch(() => "failed" as const),
    scoped ? read(ctx, { root: row.id, since: row.spoke ?? 0 }) : all,
  ]);
  return { live, flow, outcome, ledger };
}

export const survey = (ctx: Plugin.Context, rows: readonly Shaped[], signal: AbortSignal) =>
  Effect.runPromise(
    Effect.promise(() => read(ctx)).pipe(
      Effect.flatMap((all) => {
        const rank = (row: Shaped) => {
          const covered = coverage(all, row.spoke);
          if (covered === "none") return 0;
          return covered === "partial" && unlisted(row, all) ? 1 : 2;
        };
        const scoped = new Set(
          all === "failed"
            ? []
            : rows
                .map((row) => ({ id: row.id, rank: rank(row) }))
                .filter((row) => row.rank < 2)
                .toSorted((a, b) => a.rank - b.rank)
                .slice(0, SCOPED)
                .map((row) => row.id),
        );
        return Effect.forEach(
          rows,
          (row) => Effect.promise(async () => judge(row, await gather(ctx, row, all, scoped.has(row.id)))),
          { concurrency: 8 },
        );
      }),
      Effect.timeout("10 seconds"),
    ),
    { signal },
  );
