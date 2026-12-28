import { Schema, SchemaTransformation } from "effect";
import { ladder } from "../compact/limits.ts";
import { At } from "../focus/rpc.ts";
import { ancestors, items, parse, topic, type Step } from "./parse.ts";
import { occupant, phases, symbols, type Child } from "./progress.ts";
import { looks } from "./stake.ts";

export const Mark = Schema.Literals(["done", "skipped", "failed"]);
export type Mark = typeof Mark.Type;

const Numbers = Schema.Array(Schema.Int);

export const Diff = Schema.Struct({
  from: Schema.Int,
  added: Numbers,
  moved: Schema.Array(Schema.Struct({ from: Schema.Int, to: Schema.Int })),
  changed: Schema.Array(Schema.Struct({ n: Schema.Int, mark: Schema.optionalKey(Mark) })),
  dropped: Schema.Array(Schema.Struct({ n: Schema.Int, headline: Schema.String, mark: Schema.optionalKey(Mark) })),
});
export type Diff = typeof Diff.Type;

const Status = Schema.Literals(["active", "paused"]).pipe(
  Schema.decodeTo(
    Schema.Literal("active"),
    SchemaTransformation.transform<"active", "active" | "paused">({
      decode: () => "active",
      encode: (status) => status,
    }),
  ),
);

export const Flow = Schema.Struct({
  rev: Schema.Int,
  approval: Schema.optionalKey(Schema.String),
  source: Schema.String,
  status: Status,
  marks: Schema.Record(Schema.String, Mark),
  ticks: Schema.Record(Schema.String, Numbers),
  rounds: Schema.Record(Schema.String, Schema.Int),
  links: Schema.Record(Schema.String, Schema.Int),
  pins: Schema.optionalKey(Numbers),
  diff: Schema.optionalKey(Diff),
  focus: Schema.optionalKey(At),
});
export type Flow = typeof Flow.Type;

export const StoredFlow = Schema.Struct({ ...Flow.fields, drive: Schema.optionalKey(Schema.Json) }).pipe(
  Schema.decodeTo(
    Schema.toType(Flow),
    SchemaTransformation.transform<Flow, Flow & { readonly drive?: Schema.Json }>({
      decode: ({ drive: _, ...flow }) => flow,
      encode: (flow) => flow,
    }),
  ),
);
export const readFlow = Schema.decodeUnknownSync(StoredFlow, { onExcessProperty: "error" });

export function utc(at = new Date()) {
  return at.toISOString();
}

export function completed(flow: Flow, list: readonly Step[] = steps(flow)) {
  return list.length > 0 && list.every(({ n }) => settled(flow, n));
}

export function involved(flow: Flow) {
  return flow.focus !== undefined || parse(flow.source).stake === "focus";
}

export function since(flow: Flow, at: string): Flow {
  const { stake, steps: list } = parse(flow.source);
  return stake !== "focus" && completed(flow, list) ? flow : { ...flow, focus: at };
}

export type Change = {
  readonly done?: readonly number[];
  readonly skip?: readonly number[];
  readonly fail?: readonly number[];
  readonly repair?: readonly number[];
  readonly check?: { readonly step: number; readonly items: readonly number[] };
};

function steps(flow: Flow) {
  return parse(flow.source).steps;
}

export function start(prior: Flow | undefined, source: string): Flow {
  const { title, steps: next, errors } = parse(source);
  if (errors.length)
    throw new Error(
      ["The workflow plan has errors:", ...errors.map(({ line, message }) => `line ${line}: ${message}`)].join("\n"),
    );
  if (!next.length) throw new Error("The workflow plan has no steps.");
  if (prior) running(prior, title);
  const fresh: Flow = {
    rev: (prior?.rev ?? 0) + 1,
    source,
    status: "active",
    marks: {},
    ticks: {},
    rounds: {},
    links: {},
  };
  if (!prior) return fresh;
  const old = steps(prior);
  const [was, now] = [versions(old), versions(next)];
  const pairs = match(old, next).map(({ from, to }) => {
    const [before, after] = [was.get(from.n)!, now.get(to.n)!];
    return { from, to, edited: before.own !== after.own, stale: before.upstream !== after.upstream };
  });
  const same = pairs.filter(({ from, edited, stale }) => prior.marks[from.n] && !edited && !stale);
  const held = Object.fromEntries(same.map(({ from, to }) => [to.n, prior.marks[from.n]]));
  const waiting = waits({ ...fresh, marks: held }, next);
  const holds = ({ to }: Pair) => !checks(to) || held[to.n] === "skipped" || !waiting.get(to.n)!.length;
  const marks = Object.fromEntries(same.filter(holds).map(({ to }) => [to.n, held[to.n]]));
  const reset = ({ from, to }: Pair) => (marks[to.n] ? undefined : prior.marks[from.n]);
  const going = pairs.filter((pair) => !reset(pair) && seat(pair.from) === seat(pair.to));
  const ticks = going
    .filter(({ stale }) => !stale)
    .map(({ from, to }) => [to.n, carry(from, to, prior.ticks[from.n] ?? [])] as const);
  const linked = new Map(going.filter(({ from, to }) => extended(from, to)).map(({ from, to }) => [from.n, to.n]));
  const pins = pairs.flatMap(({ from, to }) =>
    prior.pins?.includes(from.n) && to.owner.kind === "lane" ? [to.n] : [],
  );
  const names = new Set(
    next
      .filter(({ n }) => pins.includes(n))
      .map(lane)
      .filter(Boolean),
  );
  for (const step of next) {
    if (names.has(lane(step)) && !pins.includes(step.n)) pins.push(step.n);
  }
  const diff: Diff = {
    from: prior.rev,
    added: next.filter((step) => !pairs.some((pair) => pair.to === step)).map(({ n }) => n),
    moved: pairs.filter(({ from, to }) => from.n !== to.n).map(({ from, to }) => ({ from: from.n, to: to.n })),
    changed: pairs
      .filter((pair) => pair.edited || pair.stale || reset(pair))
      .map((pair) => marked({ n: pair.to.n }, reset(pair))),
    dropped: old
      .filter((step) => !pairs.some((pair) => pair.from === step))
      .map(({ n, headline }) => marked({ n, headline }, prior.marks[n])),
  };
  return {
    ...fresh,
    ...(pins.length && { pins: pins.sort((a, b) => a - b) }),
    marks,
    ticks: Object.fromEntries(ticks.filter(([, held]) => held.length)),
    rounds: Object.fromEntries(
      pairs.flatMap(({ from, to }) => (prior.rounds[from.n] ? [[to.n, prior.rounds[from.n]]] : [])),
    ),
    links: Object.fromEntries(
      Object.entries(prior.links).flatMap(([child, n]) => (linked.has(n) ? [[child, linked.get(n)!]] : [])),
    ),
    diff,
  };
}

function running(prior: Flow, title: string) {
  const current = parse(prior.source);
  const short = topic(current.title);
  if (short === topic(title)) return;
  const count = current.steps.filter(({ n }) => settled(prior, n)).length;
  throw new Error(
    [
      `Workflow rev ${prior.rev} "${current.title}" is still running (${count}/${current.steps.length} steps settled).`,
      `If this revises it, keep the heading's short title "${short}".`,
      "If it is a different task, finish this one first with workflow({ end: true }) in its own call, then propose the new one.",
    ].join("\n"),
  );
}

export function update(flow: Flow, change: Change): Flow {
  const { steps: list, stake } = parse(flow.source);
  const known = new Map(list.map((step) => [step.n, step]));
  const { done = [], skip = [], fail = [], repair = [], check } = change;
  const named = [...done, ...skip, ...fail, ...repair, ...(check ? [check.step] : [])];
  const unknown = [...new Set(named.filter((n) => !known.has(n)))];
  if (unknown.length) throw new Error(`Rev ${flow.rev} has no step ${unknown.join(", ")}.`);
  const twice = [...new Set([...done, ...skip, ...fail])].filter(
    (n) => [done, skip, fail].filter((group) => group.includes(n)).length > 1,
  );
  if (twice.length) throw new Error(`Step ${twice.join(", ")} has more than one mark in this call.`);
  const marks: Record<string, Mark> = { ...flow.marks };
  const ticks: Record<string, readonly number[]> = { ...flow.ticks };
  const rounds: Record<string, number> = { ...flow.rounds };
  for (const [mark, group] of [
    ["done", done],
    ["skipped", skip],
    ["failed", fail],
  ] as const)
    for (const n of group) marks[n] = mark;
  const waiting = waits({ ...flow, marks }, list);
  const early = done.flatMap((n) => {
    const open = waiting.get(n)!;
    return open.length ? [`step ${n} waits on ${open.join(", ")}`] : [];
  });
  if (early.length)
    throw new Error(
      `Nothing marked: ${early.join("; ")}. Finish what comes first, or skip it if the work doesn't need it.`,
    );
  const { gates, reopened } = reopen(list, { ...flow, marks }, repair);
  for (const gate of gates) rounds[gate] = (rounds[gate] ?? 0) + 1;
  for (const n of reopened) {
    delete marks[n];
    delete ticks[n];
  }
  if (check) ticks[check.step] = tick(known.get(check.step)!, ticks[check.step] ?? [], check.items);
  const next = { ...flow, marks, ticks, rounds };
  if (flow.focus && stake !== "focus" && (completed(flow, list) || completed(next, list))) delete next.focus;
  return next;
}

export function link(flow: Flow, child: string, step: number): Flow {
  if (!steps(flow).some(({ n }) => n === step)) throw new Error(`Rev ${flow.rev} has no step ${step}.`);
  return { ...flow, links: { ...flow.links, [child]: step } };
}

export function unlink(flow: Flow, child: string): Flow {
  const { [child]: _, ...links } = flow.links;
  return { ...flow, links };
}

export function ready(flow: Flow, list: readonly Step[] = steps(flow)) {
  const waiting = waits(flow, list);
  return list.filter(({ n }) => !flow.marks[n] && !waiting.get(n)!.length).map(({ n }) => n);
}

export function status(flow: Flow, lanes: Readonly<Record<string, Child>> = {}) {
  const list = steps(flow);
  const open = ready(flow, list);
  const waiting = waits(flow, list);
  const held = (id: string) => lanes[id]?.lane;
  const phased = phases(flow, list, open, held);
  const { title, stake } = parse(flow.source);
  const head = `Workflow rev ${flow.rev}: ${title}${stake ? ` [stake: ${looks[stake].label}]` : ""}`;
  const rows = list.map((step) => {
    const count = items(step).length;
    const phase = phased[step.n] ?? "waiting";
    const name = lanes[occupant(flow.links, step.n, phase, held) ?? ""]?.name;
    const state =
      phase === "waiting" ? `waits on ${waiting.get(step.n)!.join(", ")}` : name ? `${phase}: ${name}` : phase;
    const extra = [
      count ? `${flow.ticks[step.n]?.length ?? 0}/${count} items` : "",
      step.repair ? `repair ${flow.rounds[step.n] ?? 0}/${step.repair.max}` : "",
    ].filter(Boolean);
    return `${symbols[phase]} ${step.n} ${who(step)}: ${step.headline} [${state}]${extra.map((text) => ` ${text}`).join("")}`;
  });
  const checklist = list
    .filter(({ n }) => open.includes(n))
    .flatMap((step) =>
      items(step).map(({ n, text }) => `  ${step.n}.${n} [${flow.ticks[step.n]?.includes(n) ? "x" : " "}] ${text}`),
    );
  const launch = open.filter((n) => phased[n] === "ready");
  return [head, ...rows, `Ready: ${launch.join(", ") || "none"}`, ...checklist].join("\n");
}

const perStep = 18_000;

function thousands(tokens: number) {
  return `${Math.round(tokens / 1000)}K`;
}

export function headroom(flow: Flow, tokens: number | undefined, target = ladder().target) {
  const open = steps(flow).filter(({ n }) => !settled(flow, n)).length;
  const cost = open * perStep;
  const estimate = `${open} unfinished step${open === 1 ? "" : "s"} × ~${thousands(perStep)} ≈ ${thousands(cost)} estimated growth`;
  if (tokens === undefined)
    return `Headroom: root context not measured since the last compaction; compact target at ${thousands(target)}; ${estimate}.`;
  const room = Math.max(target - tokens, 0);
  return [
    `Headroom: root context ${thousands(tokens)}; ${thousands(room)} until the compact target at ${thousands(target)}; ${estimate}.`,
    cost > room &&
      "Warning: estimated growth exceeds headroom; assess the actual work and end the workflow at an earlier boundary if needed.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function entries({ added, moved, changed, dropped }: Diff) {
  return [
    { label: "added", text: added.join(", ") },
    { label: "renumbered", text: moved.map(({ from, to }) => `${from}→${to}`).join(", ") },
    { label: "changed", text: changed.map(({ n, mark }) => `${n}${mark ? ` (was ${mark}, reset)` : ""}`).join(", ") },
    ...dropped.map(({ n, mark, headline }) => ({
      label: "dropped",
      text: `${n}${mark ? ` (was ${mark})` : ""} ${headline}`,
    })),
  ].filter(({ text }) => text);
}

export function describe(diff: Diff, source: string) {
  const lines = entries(diff);
  const reset = new Set(diff.changed.filter(({ mark }) => mark).map(({ n }) => n));
  const [rerun, remark] = [true, false].map((check) =>
    parse(source)
      .steps.filter((step) => reset.has(step.n) && checks(step) === check)
      .map(({ n }) => n),
  );
  return [
    `Revised from rev ${diff.from}${lines.length ? ":" : " with no step changes."}`,
    ...lines.map(({ label, text }) => `  ${label}: ${text}`),
    ...(remark.length ? [`Re-mark ${remark.join(", ")} if the earlier result still holds.`] : []),
    ...(rerun.length ? [`Run ${rerun.join(", ")} again: the earlier result doesn't cover this plan.`] : []),
  ].join("\n");
}

export function place({ owner }: Step) {
  return owner.kind === "lane" ? `${owner.role}/${owner.scope}` : owner.kind;
}

function who(step: Step) {
  return [place(step), lane(step)].filter(Boolean).join(" ");
}

function lane({ owner }: Step) {
  return owner.kind === "lane" ? owner.lane : undefined;
}

function seat(step: Step) {
  const { owner } = step;
  return owner.kind === "lane" && !owner.lane ? `${place(step)} ${owner.model}#${owner.variant}` : who(step);
}

function phrases({ headline }: Step) {
  const title = topic(headline);
  const parts = title === headline ? [headline] : [headline, title, headline.slice(title.length + 2)];
  return parts.map((part) => part.trim().toLowerCase()).filter(Boolean);
}

function similar(a: Step, b: Step) {
  const mine = phrases(a);
  return phrases(b).some((phrase) => mine.includes(phrase));
}

export function judges({ owner }: Step) {
  return owner.kind === "lane" && (owner.role === "review" || owner.role === "verify");
}

export function checks(step: Step) {
  return judges(step) || step.owner.kind === "gate" || step.owner.kind === "you";
}

export function wording({ headline, details, owner }: Step) {
  return JSON.stringify([headline, details, owner]);
}

export function versions(list: readonly Step[]) {
  const before = ancestors(list);
  return new Map(
    list.map((step) => {
      const upstream = checks(step) ? list.filter(({ n }) => before.get(step.n)!.has(n)) : [];
      return [step.n, { own: wording(step), upstream: upstream.map(wording).toSorted().join("\n") }];
    }),
  );
}

type Pair = { readonly from: Step; readonly to: Step };

const signs: readonly ((from: Step, to: Step) => boolean)[] = [
  (from, to) => wording(from) === wording(to),
  (from, to) => lane(from) !== undefined && seat(from) === seat(to),
  (from, to) => place(from) === place(to),
  (from, to) => from.headline === to.headline,
  similar,
  (from, to) => from.n === to.n,
];

export function match(old: readonly Step[], next: readonly Step[]): Pair[] {
  const ranked = old
    .flatMap((from) => next.map((to) => ({ from, to, shared: signs.map((sign) => sign(from, to)) })))
    .filter(({ shared }) => shared.filter(Boolean).length > 1)
    .map(({ shared, ...pair }) => ({ ...pair, rank: shared.reduce((sum, sign) => sum * 2 + Number(sign), 0) }))
    .toSorted((a, b) => b.rank - a.rank);
  const heirs = new Map<Step, Step>();
  const sources = new Map<Step, Step>();
  for (const { from, to } of ranked) {
    if (heirs.has(from) || sources.has(to)) continue;
    heirs.set(from, to);
    sources.set(to, from);
  }
  return next.flatMap((to) => {
    const from = sources.get(to);
    return from ? [{ from, to }] : [];
  });
}

function extended(from: Step, to: Step) {
  const now = items(to);
  return items(from).every(({ text }, at) => now[at]?.text === text);
}

function carry(from: Step, to: Step, ticked: readonly number[]) {
  const copies = (step: Step) =>
    items(step).map(({ n, text }, at, all) => ({
      n,
      key: `${all.slice(0, at).filter((item) => item.text === text).length} ${text}`,
    }));
  const done = new Set(copies(from).flatMap(({ n, key }) => (ticked.includes(n) ? [key] : [])));
  return copies(to).flatMap(({ n, key }) => (done.has(key) ? [n] : []));
}

function looped(upstream: ReadonlyMap<number, ReadonlySet<number>>, targets: readonly number[], n: number) {
  return targets.includes(n) || targets.some((target) => upstream.get(n)?.has(target));
}

function marked<T extends object>(value: T, mark: Mark | undefined) {
  return mark ? { ...value, mark } : value;
}

export function settled(flow: Flow, n: number) {
  return flow.marks[n] === "done" || flow.marks[n] === "skipped";
}

export function waits(flow: Flow, list: readonly Step[] = steps(flow)) {
  const before = ancestors(list);
  return new Map(
    list.map((step) => {
      const open = list.filter(({ n }) => before.get(step.n)!.has(n) && !settled(flow, n)).map(({ n }) => n);
      return [step.n, open.filter((n) => !open.some((other) => before.get(other)!.has(n)))];
    }),
  );
}

function reopen(list: readonly Step[], { marks, rounds }: Flow, targets: readonly number[]) {
  if (!targets.length) return { gates: [], reopened: [] };
  const gates = new Map<Step, number[]>();
  for (const n of targets) {
    const listing = list.filter((step) => step.repair?.to.includes(n));
    const gate = listing.find((step) => marks[step.n] === "failed") ?? listing[0];
    if (!gate) throw new Error(`Step ${n} is not a repair target of any gate.`);
    gates.set(gate, [...(gates.get(gate) ?? []), n]);
  }
  for (const gate of gates.keys()) {
    const used = rounds[gate.n] ?? 0;
    const max = gate.repair!.max;
    if (used >= max)
      throw new Error(
        `Gate ${gate.n} has used ${used}/${max} repair rounds. Stop repairing and question the premise: launch \`verify/decide\`, or bring it to the user in Focus.`,
      );
  }
  const upstream = ancestors(list);
  const reopened = list.filter(({ n }) => looped(upstream, targets, n)).map(({ n }) => n);
  return { gates: [...gates.keys()].map(({ n }) => n), reopened };
}

function tick(step: Step, ticked: readonly number[], picked: readonly number[]) {
  const count = items(step).length;
  const bad = picked.filter((index) => !Number.isInteger(index) || index < 1 || index > count);
  if (bad.length)
    throw new Error(
      `Step ${step.n} has ${count ? `items 1-${count}` : "no checklist items"}; ${bad.join(", ")} ${bad.length > 1 ? "are" : "is"} out of range.`,
    );
  return [...new Set([...ticked, ...picked])].toSorted((a, b) => a - b);
}
