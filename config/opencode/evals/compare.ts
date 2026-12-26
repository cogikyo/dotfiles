import { createHash } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { grade, rules, type Grade, type Judge, type Standard, type View } from "./grade";
import { cutoff, decide, falseAlarms, rate, type Group, type Tally, type Verdict } from "./stats";

export type Trial = Standard & {
  id: string;
  kind: "fix" | "keep";
  rule: string;
  frame: Record<string, unknown>;
  loaded: string[];
  changed?: string[];
};
type Side = { id: string; label: string; model: string };
type Spent = { ms: number; output: number; cost?: number };
type Run = { view: View; at: number; spent?: Spent; failed?: string; late?: boolean };

type Plan = {
  store: string;
  rig: string;
  trials: Trial[];
  a: Side;
  b: Side;
  judge: { model: string; ask: Judge };
  repeats: number;
  parallel: number;
  play: (trial: Trial, side: Side) => Promise<Run>;
  tell?: (line: string) => void;
};

export type Marked = { n: number; at: number; grade: Grade; saw: boolean; spent?: Spent };
type Pair = { trial: Trial; a: Marked[]; b: Marked[] };
type Failure = { on: "a" | "b"; line: string; late: boolean };
export type Result = { plan: Plan; pairs: Pair[]; failures: Failure[]; stopped: boolean };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 10);
const slug = (text: string) => text.replaceAll(/[^\w.-]+/g, "_");
const giveUp = 6;

async function load<T>(file: string): Promise<T | undefined> {
  const saved = Bun.file(file);
  return (await saved.exists()) ? ((await saved.json()) as T) : undefined;
}

async function save(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  const draft = `${file}.${process.pid}.tmp`;
  await Bun.write(draft, JSON.stringify(value, null, 2));
  await rename(draft, file);
}

function files(plan: Plan, trial: Trial, side: Side, n: number) {
  const played = digest([trial.setup, trial.input, trial.frame]);
  const marked = digest([trial.pass, trial.fail, trial.checks, rules, plan.judge.model]);
  const at = path.join(plan.rig, side.id, `${trial.id}.${played}`, slug(side.model));
  return {
    run: path.join(plan.store, "runs", at, `${n}.json`),
    grade: path.join(plan.store, "grades", at, `${n}.${marked}.json`),
  };
}

function saw({ changed = [], loaded }: Trial, { steps }: View) {
  const own = steps
    .flatMap(({ acts }) => acts)
    .filter(({ tool, result }) => tool === "skill" && result?.startsWith("<skill_content"))
    .map(({ input }) => (input as { id: string }).id);
  return [...loaded, ...own].some((id) => changed.includes(id));
}

export async function collect(plan: Plan): Promise<Result> {
  const pairs = plan.trials.map((trial): Pair => ({ trial, a: [], b: [] }));
  const failures: Failure[] = [];
  let inARow = 0;

  // Vary which side goes first to limit time bias.
  const jobs = Array.from({ length: plan.repeats }, (_, n) =>
    pairs.flatMap((pair, i) =>
      ((n + i) % 2 ? (["a", "b"] as const) : (["b", "a"] as const)).map((on) => ({ pair, on, n })),
    ),
  ).flat();

  const work = async ({ pair, on, n }: (typeof jobs)[number]) => {
    const { trial } = pair;
    const side = plan[on];
    const file = files(plan, trial, side, n);
    const name = `${trial.id} ${on.toUpperCase()} #${n + 1}`;
    let late = false;
    try {
      let run = await load<Run>(file.run);
      if (!run) {
        run = await plan.play(trial, side);
        late = run.late ?? false;
        if (run.failed) throw new Error(run.failed);
        await save(file.run, run);
      }
      let mark = await load<Grade>(file.grade);
      if (!mark) {
        mark = await grade(trial, run.view, plan.judge.ask);
        await save(file.grade, mark);
      }
      pair[on].push({ n, at: run.at, grade: mark, saw: saw(trial, run.view), spent: run.spent });
      inARow = 0;
      plan.tell?.(`${name}: ${mark.mark} (${mark.by}) ${mark.why}`);
    } catch (error) {
      inARow++;
      const line = `${name}: ${error instanceof Error ? error.message : String(error)}`;
      failures.push({ on, line, late });
      plan.tell?.(line);
    }
  };

  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: plan.parallel }, async () => {
      for (let job = queue.shift(); job && inARow < giveUp; job = queue.shift()) await work(job);
    }),
  );
  return { plan, pairs, failures, stopped: inARow >= giveUp };
}

const settled = (runs: Marked[]) => runs.filter(({ grade }) => grade.mark !== "unclear");
const passes = (runs: Marked[]) => settled(runs).map(({ grade }) => grade.mark === "pass");
const percent = (part: number) => `${Math.round(part * 100)}%`;
const points = (change: number) => `${change > 0 ? "+" : ""}${Math.round(change * 100)}`;
const chance = (p: number) => (p < 0.001 ? "under 0.1%" : `${(p * 100).toFixed(p < 0.1 ? 1 : 0)}%`);

const headline: Record<Verdict, string> = {
  better: "B is better",
  worse: "B is worse",
  mixed: "B fixes something and breaks something",
  unclear: "No difference we can see",
};

function sum(name: string, group: Group) {
  const range = group.range
    ? ` Averaged over many cases like these, the change is likely between ${points(group.range[0])} and ${points(group.range[1])}. A single case can move further.`
    : " Too few cases to say anything about others like them.";
  return `- **${name}** (${group.cases}): ${percent(group.a)} → ${percent(group.b)}, ${points(group.change)} points. Chance of a gap this big from luck alone: ${chance(group.p)}. These runs would usually catch a change of ${Math.round(group.visible * 100)} points.${range}`;
}

function sight(pairs: Pair[]) {
  const alike = pairs.filter(({ trial }) => trial.changed);
  if (!alike.length) return [];
  const count = (runs: Marked[]) => `${runs.filter((run) => run.saw).length}/${runs.length}`;
  const changed = [...new Set(alike.flatMap(({ trial }) => trial.changed!))].toSorted();
  return [
    "",
    "## Who saw the change",
    "",
    `The agent starts with the same prompt and tools in both copies${alike.length < pairs.length ? " in these cases" : ""}, so an edit only counts in runs that had a changed skill loaded. ${changed.length ? `Changed: ${changed.join(", ")}.` : "No skill changed."}`,
    "",
    "| Case | A | B | |",
    "| --- | --- | --- | --- |",
    ...alike.map(({ trial, a, b }) => {
      const runs = [...a, ...b];
      const note = runs.length && !runs.some((run) => run.saw) ? "never saw the change" : "";
      return `| ${trial.id} | ${count(a)} | ${count(b)} | ${note} |`;
    }),
  ];
}

const average = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length;

function spending(pairs: Pair[]) {
  const cases = pairs
    .map(({ a, b }) => ({ a: a.flatMap((run) => run.spent ?? []), b: b.flatMap((run) => run.spent ?? []) }))
    .filter(({ a, b }) => a.length && b.length);
  if (!cases.length) return [];
  const row = (name: string, of: keyof Spent, show: (value: number) => string) => {
    const mean = (on: "a" | "b") => average(cases.map((spent) => average(spent[on].map((run) => run[of] ?? NaN))));
    const [a, b] = [mean("a"), mean("b")];
    const cell = (value: number) => (Number.isFinite(value) ? show(value) : "unknown");
    const change = a && Number.isFinite(b / a) ? `${points(b / a - 1)}%` : "";
    return `| ${name} | ${cell(a)} | ${cell(b)} | ${change} |`;
  };
  return [
    "",
    "## Average play",
    "",
    `Over ${cases.length} cases, each weighted the same. Plays that failed or ran out of time aren't counted.`,
    "",
    "| | A | B | |",
    "| --- | --- | --- | --- |",
    row("Cost at API prices", "cost", (value) => `$${value.toFixed(2)}`),
    row("Minutes", "ms", (value) => (value / 60_000).toFixed(1)),
    row("Tokens written", "output", (value) => Math.round(value).toLocaleString("en-US")),
  ];
}

export function report({ plan, pairs, failures, stopped }: Result) {
  const usable = pairs.filter(({ a, b }) => Math.min(settled(a).length, settled(b).length) > 2);
  const tallies = usable.map(({ trial, a, b }): Tally => ({
    id: trial.id,
    kind: trial.kind,
    a: passes(a),
    b: passes(b),
  }));
  const { verdict, fix, keep, table } = decide(tallies);
  const left = pairs.filter((pair) => !usable.includes(pair));
  const flat = table.filter(({ a, b }) => (rate(a) === 0 && rate(b) === 0) || (rate(a) === 1 && rate(b) === 1));
  const sides = (count: (on: "a" | "b") => number) => `A ${count("a")}, B ${count("b")}`;
  const vague = sides((on) => pairs.flatMap((pair) => pair[on]).filter((run) => run.grade.mark === "unclear").length);
  const total = pairs.reduce((count, { a, b }) => count + a.length + b.length, 0);
  const times = pairs.flatMap(({ a, b }) => [...a, ...b].map((run) => run.at));
  const age = times.length ? (Math.max(...times) - Math.min(...times)) / 3_600_000 : 0;
  const alarms = falseAlarms(tallies.map(({ id, kind, a }) => ({ id, kind, a })));
  const failed = sides((on) => failures.filter((failure) => failure.on === on).length);
  const late = sides((on) => failures.filter((failure) => failure.on === on && failure.late).length);
  const title = tallies.length === 0 ? "No answer: too few runs were graded" : headline[verdict];

  const lines = [
    `# ${title}${stopped && tallies.length ? " (unfinished)" : ""}`,
    "",
    `A is ${plan.a.label}, on ${plan.a.model}. B is ${plan.b.label}, on ${plan.b.model}. Up to ${plan.repeats} runs of each case per side.`,
    "",
    ...(fix ? [sum("Behaviour to fix", fix)] : []),
    ...(keep ? [sum("Behaviour to keep", keep)] : []),
    "",
    "| Case | Kind | A | B | Points | Luck | |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...table
      .toSorted((x, y) => x.kind.localeCompare(y.kind) || x.change - y.change)
      .map(({ id, kind, a, b, change, p, adjusted }) => {
        const note = adjusted < cutoff ? "clear" : p < 0.05 ? "worth a look" : "";
        const score = (runs: boolean[]) => `${runs.filter(Boolean).length}/${runs.length}`;
        return `| ${id} | ${kind} | ${score(a)} | ${score(b)} | ${points(change)} | ${chance(p)} | ${note} |`;
      }),
    ...sight(pairs),
    ...spending(usable),
    "",
    "## How far to trust this",
    "",
    `- **Runs:** ${total} graded. The judge couldn't decide: ${vague}. Failed and not counted: ${failed}. Of those, out of time: ${late}.${stopped ? ` Stopped early after ${giveUp} failures in a row.` : ""}`,
    `- **Cutoff:** a difference counts when luck alone would give one that big less than ${chance(cutoff)} of the time. That is 5% shared by three tests.`,
    ...(tallies.length
      ? [
          `- **False alarms:** splitting A's own runs in half and comparing the halves claims a difference ${percent(alarms)} of the time.`,
        ]
      : []),
    ...(age > 6
      ? [
          `- **Age:** the oldest and newest runs are ${Math.round(age)} hours apart, so the model may have changed between them.`,
        ]
      : []),
    ...(flat.length
      ? [
          `- **Can't tell copies apart yet:** ${flat.map(({ id, a }) => `${id} (always ${a[0] ? "passes" : "fails"})`).join(", ")}.`,
        ]
      : []),
    ...(left.length ? [`- **Too few graded runs to count:** ${left.map(({ trial }) => trial.id).join(", ")}.`] : []),
    ...(failures.length ? ["", "## Failed runs", "", ...failures.slice(0, 20).map(({ line }) => `- ${line}`)] : []),
  ];
  return { verdict: tallies.length ? verdict : undefined, text: `${lines.join("\n")}\n` };
}
