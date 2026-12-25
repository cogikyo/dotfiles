export type Tally = { id: string; kind: "fix" | "keep"; a: boolean[]; b: boolean[] };

export type Group = {
  cases: number;
  a: number;
  b: number;
  change: number;
  p: number;
  visible: number;
  range?: [number, number];
};

type Row = Tally & { change: number; p: number; adjusted: number };

export type Verdict = "better" | "worse" | "mixed" | "unclear";

const alpha = 0.05;
export const cutoff = alpha / 3; // Two group tests and one family of case tests.
const fewest = 6;

const mean = (xs: readonly number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
export const rate = (runs: readonly boolean[]) => runs.filter(Boolean).length / runs.length;
const gap = (cases: readonly Pick<Tally, "a" | "b">[]) => mean(cases.map(({ a, b }) => rate(b) - rate(a)));

export function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

function shuffled<T>(items: readonly T[], random: () => number) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function permute(cases: readonly Tally[], random: () => number, rounds = 10_000) {
  const seen = Math.abs(gap(cases));
  let asBig = 0;
  for (let round = 0; round < rounds; round++) {
    const mixed = cases.map(({ a, b }) => {
      const runs = shuffled([...a, ...b], random);
      return { a: runs.slice(0, a.length), b: runs.slice(a.length) };
    });
    if (Math.abs(gap(mixed)) >= seen - 1e-9) asBig++;
  }
  return (asBig + 1) / (rounds + 1);
}

/** Two-sided Fisher test. */
export function exact(a: readonly boolean[], b: readonly boolean[]) {
  const n = a.length + b.length;
  const passes = [...a, ...b].filter(Boolean).length;
  const logs = [0];
  for (let i = 1; i <= n; i++) logs.push(logs[i - 1]! + Math.log(i));
  const choose = (from: number, take: number) => logs[from]! - logs[take]! - logs[from - take]!;
  const chance = (x: number) => Math.exp(choose(a.length, x) + choose(b.length, passes - x) - choose(n, passes));
  const seen = chance(a.filter(Boolean).length);
  let total = 0;
  for (let x = Math.max(0, passes - b.length); x <= Math.min(a.length, passes); x++) {
    const p = chance(x);
    if (p <= seen * (1 + 1e-9)) total += p;
  }
  return Math.min(1, total);
}

function holm(ps: readonly number[]) {
  const order = ps.map((p, i) => ({ p, i })).toSorted((x, y) => x.p - y.p);
  const out = Array.from<number>({ length: ps.length });
  let floor = 0;
  order.forEach(({ p, i }, rank) => {
    floor = Math.max(floor, Math.min(1, p * (ps.length - rank)));
    out[i] = floor;
  });
  return out;
}

// Student's t at 97.5%, starting at one degree of freedom.
const t975 = [
  12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.2, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.1, 2.09, 2.09,
  2.08, 2.07, 2.07, 2.06, 2.06, 2.06, 2.05, 2.05, 2.05, 2.04,
];

function range(changes: readonly number[]): [number, number] | undefined {
  if (changes.length < fewest) return undefined;
  const center = mean(changes);
  const spread = Math.sqrt(changes.reduce((sum, x) => sum + (x - center) ** 2, 0) / (changes.length - 1));
  const reach = ((t975[changes.length - 2] ?? 1.96) * spread) / Math.sqrt(changes.length);
  return [Math.max(-1, center - reach), Math.min(1, center + reach)];
}

/** Smoothing keeps variance positive for unanimous runs; 3.24 targets 80% power at the two-sided cutoff. */
function visible(cases: readonly Tally[]) {
  const variance = (runs: readonly boolean[]) => {
    const p = (runs.filter(Boolean).length + 1) / (runs.length + 2);
    return (p * (1 - p)) / runs.length;
  };
  const total = cases.reduce((sum, { a, b }) => sum + variance(a) + variance(b), 0);
  return Math.min(1, (3.24 * Math.sqrt(total)) / cases.length);
}

function summarize(cases: readonly Tally[], random: () => number, rounds?: number): Group | undefined {
  if (cases.length === 0) return undefined;
  return {
    cases: cases.length,
    a: mean(cases.map(({ a }) => rate(a))),
    b: mean(cases.map(({ b }) => rate(b))),
    change: gap(cases),
    p: permute(cases, random, rounds),
    visible: visible(cases),
    range: range(cases.map(({ a, b }) => rate(b) - rate(a))),
  };
}

export function rows(cases: readonly Tally[]): Row[] {
  const ps = cases.map(({ a, b }) => exact(a, b));
  const adjusted = holm(ps);
  return cases.map((one, i) => ({ ...one, change: rate(one.b) - rate(one.a), p: ps[i]!, adjusted: adjusted[i]! }));
}

export function decide(cases: readonly Tally[], random = seeded(1), rounds?: number) {
  const fix = summarize(
    cases.filter(({ kind }) => kind === "fix"),
    random,
    rounds,
  );
  const keep = summarize(
    cases.filter(({ kind }) => kind === "keep"),
    random,
    rounds,
  );
  const table = rows(cases);
  const moved = (sign: 1 | -1) =>
    [fix, keep].some((group) => group && group.p < cutoff && Math.sign(group.change) === sign) ||
    table.some((row) => row.adjusted < cutoff && Math.sign(row.change) === sign);
  const up = moved(1);
  const down = moved(-1);
  const verdict: Verdict = up && down ? "mixed" : up ? "better" : down ? "worse" : "unclear";
  return { verdict, fix, keep, table };
}

export function falseAlarms(cases: readonly Omit<Tally, "b">[], random = seeded(2), splits = 400) {
  let alarms = 0;
  for (let split = 0; split < splits; split++) {
    const halves = cases.map(({ id, kind, a }) => {
      const runs = shuffled(a, random);
      const half = Math.floor(runs.length / 2);
      return { id, kind, a: runs.slice(0, half), b: runs.slice(half, half * 2) };
    });
    if (decide(halves, random, 600).verdict !== "unclear") alarms++;
  }
  return alarms / splits;
}
