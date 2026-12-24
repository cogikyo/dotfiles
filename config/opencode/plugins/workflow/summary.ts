import { Schema } from "effect";
import { family } from "../lanes/label.ts";
import { fences, items, parse, shipped, type Detail as Note, type Line, type Step, type Workflow } from "./parse.ts";
import { complete, phases, type Child } from "./progress.ts";
import { bytes, Card, caps, Detail, space, Summary, type Reply } from "./rpc.ts";
import { ready, type Flow } from "./state.ts";

type Sized = { summary: Summary; size: number };

const edges = new RegExp(`^[${space}]+|[${space}]+$`, "gu");

export function summarize(root: string, flow: Flow, lanes: Readonly<Record<string, Child>>): Sized {
  const { title, stake, steps } = parse(flow.source);
  const phased = phases(flow, steps, ready(flow, steps), (id) => lanes[id]?.lane);
  const rows = steps.map((step) => {
    const listed = items(step);
    const ticks = new Set(flow.ticks[step.n]);
    return {
      n: step.n,
      owner: kind(step),
      headline: shorten(clean(step.headline), caps.headline),
      phase: phased[step.n],
      after: step.after.slice(0, caps.after),
      items: listed.length,
      ticked: listed.filter((item) => ticks.has(item.n)).length,
    };
  });
  const summary = Schema.decodeUnknownSync(Summary)({
    root,
    rev: flow.rev,
    ...(flow.approval && { form_id: flow.approval }),
    title: shorten(clean(title), caps.title),
    ...(stake && { stake }),
    status: flow.status,
    done: complete(phased),
    total: steps.length,
    you: rows.some((row) => row.owner === "you" && row.phase === "ready"),
    roles: [...new Set(rows.filter((row) => row.phase === "running").map((row) => row.owner))],
    steps: rows.slice(0, caps.steps),
  });
  const size = bytes(summary);
  if (size > caps.summary) throw new Error(`summary is ${size} bytes, over ${caps.summary}`);
  return { summary, size };
}

export function pack(found: readonly Sized[]): Reply {
  const sized = found.map((entry) => ({ ...entry, id: bytes(entry.summary.root) }));
  let used = sized.reduce((sum, { id }) => sum + id + 1, bytes({ output: { summaries: [], deferred: [] } }));
  let kept = 0;
  for (const { size, id } of sized) {
    if (used + size - id > caps.reply) break;
    used += size - id;
    kept += 1;
  }
  return {
    summaries: sized.slice(0, kept).map(({ summary }) => summary),
    deferred: sized.slice(kept).map(({ summary }) => summary.root),
  };
}

export function cards(text: string) {
  const found: Card[] = [];
  for (const { text: body, partial } of fences(text).slice(0, caps.card.fences)) {
    const card = draw(parse(body, partial), partial);
    if (bytes(card) > caps.card.bytes) break;
    found.push(Schema.decodeUnknownSync(Card)(card));
  }
  return found;
}

function check(value: string | undefined, limit: number, label: string) {
  if (value !== undefined && (!value || clean(value) !== value || Array.from(value).length > limit))
    throw new Error(`${label} needs 1–${limit} characters without control characters.`);
}

const plain = (detail: Note): detail is Exclude<Note, Line> => !shipped(detail);

export function proposal(workflow: Workflow): Card {
  const { title, summary, steps, errors } = workflow;
  if (!title || errors.length || !steps.length || steps.length > caps.steps)
    throw new Error("A proposal needs a title and 1–40 valid steps.");
  check(title, caps.title, "Workflow title");
  check(summary, caps.card.summary, "Summary");
  for (const { n, owner, headline, details: all, after, repair } of steps) {
    const details = all.filter(plain);
    check(headline, caps.headline, `Step ${n} headline`);
    if (details.length > caps.card.details || after.length > caps.after || (repair && repair.to.length > caps.after))
      throw new Error(`Step ${n} exceeds the card limits for details or dependencies.`);
    for (const { text } of details) check(text, caps.card.detail, `Step ${n} detail`);
    if (owner.kind !== "lane") continue;
    check(owner.scope, caps.card.seat, `Step ${n} scope`);
    check(owner.lane, caps.card.seat, `Step ${n} lane`);
    check(owner.model && family(owner.model), caps.card.seat, `Step ${n} model family`);
    check(owner.variant, caps.card.effort, `Step ${n} effort`);
  }
  return Schema.decodeUnknownSync(Card)(draw(workflow, false));
}

export function detail(flow: Flow, lanes: Readonly<Record<string, Child>>): Detail | undefined {
  const workflow = parse(flow.source);
  const phased = phases(flow, workflow.steps, ready(flow, workflow.steps), (id) => lanes[id]?.lane);
  const card = draw(workflow, false);
  const tracked = {
    ...card,
    rev: flow.rev,
    status: flow.status,
    done: complete(phased),
    steps: card.steps.map((step) => {
      const count = step.details.filter((item) => item.kind === "item").length;
      const ticks = (flow.ticks[step.n] ?? []).filter((n) => n >= 1 && n <= count);
      return {
        ...step,
        phase: phased[step.n],
        ...(ticks.length ? { ticks } : {}),
        ...(step.repair ? { rounds: flow.rounds[step.n] ?? 0 } : {}),
      };
    }),
  };
  return bytes(tracked) > caps.card.bytes ? undefined : Schema.decodeUnknownSync(Detail)(tracked);
}

function draw({ title, stake, summary, errors, steps }: Workflow, partial: boolean): Card {
  return {
    title: shorten(clean(title), caps.title),
    ...(stake && { stake }),
    ...(summary === undefined ? {} : { summary: shorten(clean(summary), caps.card.summary) }),
    partial,
    ...(errors.length
      ? {
          errors: errors
            .slice(0, caps.card.errors)
            .map(({ line, message }) => ({ line, message: shorten(clean(message), caps.card.error) })),
        }
      : {}),
    total: steps.length,
    steps: steps.slice(0, caps.steps).map(plot),
  };
}

function plot(step: Step): Card["steps"][number] {
  const { n, owner, headline, details, after, repair } = step;
  const lane = owner.kind === "lane" && owner.role && owner.scope ? owner : undefined;
  const seats = Object.entries({
    scope: [lane?.scope, caps.card.seat],
    lane: [lane?.lane, caps.card.seat],
    model: [lane?.model && family(lane.model), caps.card.seat],
    effort: [lane?.variant, caps.card.effort],
  } as const).flatMap(([key, [value, max]]) => {
    const text = value && shorten(clean(value), max);
    return text ? [[key, text]] : [];
  });
  return {
    n,
    owner: owner.kind === "lane" ? (lane?.role ?? "") : owner.kind,
    ...Object.fromEntries(seats),
    headline: shorten(clean(headline), caps.headline),
    after: after.slice(0, caps.after),
    details: details
      .filter(plain)
      .slice(0, caps.card.details)
      .map((item) => ({ kind: item.kind, text: shorten(clean(item.text), caps.card.detail) })),
    ...(repair ? { repair: { to: repair.to.slice(0, caps.after), max: repair.max } } : {}),
  };
}

function kind({ n, owner }: Step) {
  const found = owner.kind === "lane" ? owner.role : owner.kind;
  if (!found) throw new Error(`step ${n} has no known owner role`);
  return found;
}

function clean(text: string) {
  return text
    .toWellFormed()
    .replaceAll("\0", "")
    .replace(/\p{Cc}/gu, " ")
    .replace(edges, "");
}

export function shorten(text: string, max: number) {
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points
    .slice(0, max - 1)
    .join("")
    .replace(edges, "")}…`;
}
