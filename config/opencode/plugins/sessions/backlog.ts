import type { Plugin } from "@opencode/plugin";
import { Effect, Schema } from "effect";
import { recorded, type Stored } from "../done/outcome.ts";
import { parse } from "../workflow/parse.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { ready, settled, type Flow } from "../workflow/state.ts";
import { requests } from "./handoff.ts";
import type { Episode, Member, Scanned } from "./idle.ts";

export type Shaped = Omit<Scanned, "updated"> & { updated: string };
type Ref = { sessionID: string; metadata?: Readonly<Record<string, unknown>> };
type Live = { forms: readonly Ref[]; permissions: number } | "unloaded" | "failed";
type Found = { live: Live[]; flow: Flow | undefined | null; outcome?: Stored | "failed" };

const call = Schema.is(Schema.Struct({ messageID: Schema.String, id: Schema.String }));
const open = (episode?: Episode) => episode?.state === "open" || episode?.state === "queued";
const message = (episode: Episode) => episode.ref.split("#")[0];
const unchecked = new Set(["not loaded", "ledger not read"]);
const flags = [
  ["frozen", "session hold"],
  ["proposal", "park proposal"],
  ["attention", "chat decision"],
  ["stopped", "safety stop"],
] as const;

function kind(episode: Episode) {
  if (episode.tool === "done" || episode.tool === "publish" || episode.tool === "workflow") return episode.tool;
  return episode.tool === "question" || episode.tool === "finished" ? "question" : undefined;
}

async function look({ id, directory, workspace }: Member): Promise<Live> {
  try {
    return (await requests({ directory, workspaceID: workspace }, id)) ?? "unloaded";
  } catch {
    return "failed";
  }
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
  if (shown === "approve") return "permission";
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

type Verdict = { waiting: boolean; gaps: readonly string[]; finish?: Episode; hold?: Episode };

function status(row: Shaped, { waiting, gaps, finish, hold }: Verdict) {
  if (row.activity.length) return "active";
  if (waiting) return "waiting";
  if (gaps.some((gap) => !unchecked.has(gap))) return "unknown";
  if (row.park) return "parked";
  if (row.frozen || finish?.state === "held" || hold?.state === "held") return "held";
  if ((finish && finish.state !== "answered") || hold) return "unresolved";
  return gaps.length ? "unknown" : "quiet";
}

export function judge(row: Shaped, found: Found) {
  const { live } = found;
  const finish = resolve(row.finish, row, found);
  const hold = resolve(row.hold, row, found);
  const work = plan(found.flow);
  const forms = live.flatMap((result) => (typeof result === "object" ? result.forms : []));
  const permissions = live.reduce((sum, result) => sum + (typeof result === "object" ? result.permissions : 0), 0);
  const reasons = [
    ...row.activity,
    ...(row.park ? [`park ${row.park}`] : []),
    ...flags.flatMap(([flag, reason]) => (row[flag] ? [reason] : [])),
    ...row.notes,
    ...new Set(forms.map((form) => `form ${label(form, row)}`)),
    ...(permissions ? ["permission"] : []),
    ...work.reasons,
  ];
  const gaps = [
    ...row.gaps,
    ...(live.includes("failed") ? ["live check failed"] : []),
    ...(live.includes("unloaded") ? ["not loaded"] : []),
    ...work.gaps,
    ...(found.outcome === "failed" ? ["outcomes unreadable"] : []),
  ];
  const waiting = forms.length > 0 || permissions > 0 || row.proposal || row.attention || row.stopped || work.you;
  return {
    id: row.id,
    title: row.title,
    directory: row.directory,
    updated: row.updated,
    role: row.role,
    status: status(row, { waiting, gaps, finish, hold }),
    reasons,
    gaps,
    ...(finish && { finish }),
    ...(hold && { hold }),
  };
}

async function gather(ctx: Plugin.Context, row: Shaped): Promise<Found> {
  const { finish } = row;
  const ref =
    finish?.tool === "done" && open(finish) && finish.call
      ? { sessionID: row.id, messageID: message(finish), callID: finish.call }
      : undefined;
  const [live, flow, outcome] = await Promise.all([
    Promise.all(row.members.map(look)),
    ctx
      .rpc(workflow)
      .state({ sessionID: row.id })
      .then(
        (state) => state.flow,
        () => null,
      ),
    ref && recorded(ctx.app.channel, ref).catch(() => "failed" as const),
  ]);
  return { live, flow, outcome };
}

export const survey = (ctx: Plugin.Context, rows: readonly Shaped[], signal: AbortSignal) =>
  Effect.runPromise(
    Effect.forEach(rows, (row) => Effect.promise(async () => judge(row, await gather(ctx, row))), {
      concurrency: 8,
    }).pipe(Effect.timeout("10 seconds")),
    { signal },
  );
