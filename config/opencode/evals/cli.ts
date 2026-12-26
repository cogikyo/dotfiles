import { $ } from "bun";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pricing } from "../plugins/sessions/pricing.ts";
import { Lost } from "./box.ts";
import { load } from "./case.ts";
import { collect, report, type Result, type Trial } from "./compare.ts";
import { type Copy, materialize, scratch } from "./copy.ts";
import { grade, type View } from "./grade.ts";
import { moments, turn } from "./history.ts";
import { ask, cease, finish, guard, invite, most, play as playLive, Spent } from "./live.ts";
import { capture, Halt, limit, opus, parse, play, shelf, shut } from "./play.ts";
import type { Case, Entry, Transcript } from "./types.ts";

const store = path.join(homedir(), ".local/state/opencode/sprint/evals");
const judge = "anthropic-personal/claude-sonnet-5-6#high";
const stops = {
  ended: "the agent finished its turn",
  asked: "a tool was waiting for the user",
  steps: "it reached the limit on model calls",
  timeout: "it ran out of time",
  failed: "the model or server failed",
};

const usage = `Usage:
  bun evals/cli.ts play --copy <ref|dir> --case <file> [--mock <script>] [--steps N] [--live --host <session>]
  bun evals/cli.ts prompt --copy <ref|dir> [--case <file>]
  bun evals/cli.ts compare --host <session> --a <ref|dir> --b <ref|dir> [--patch-b <file>] [--effort-a xhigh] [--effort-b xhigh] --cases <files…> [--steps 20] [--repeats 6] [--parallel 2] [--cogikyo <dir>] [--cogikyo-b <dir>]
  bun evals/cli.ts check --host <session> --cases <files…>`;

export function view({ entries, stop }: Transcript): View {
  const count = Math.max(0, ...entries.map(({ step }) => step));
  return {
    ended: stops[stop],
    steps: Array.from({ length: count }, (_, i) => {
      const mine = entries.filter(({ step }) => step === i + 1);
      const said = mine.filter((entry): entry is Extract<Entry, { type: "text" }> => entry.type === "text");
      return {
        text: said.map(({ text }) => text).join("\n\n"),
        acts: mine.flatMap((entry) =>
          entry.type === "tool" ? [{ tool: entry.tool, input: entry.input, result: entry.result }] : [],
        ),
      };
    }),
  };
}

function print({ stop, ms, steps, tokens, errors, entries }: Transcript) {
  for (const entry of entries) {
    if (entry.type !== "tool") console.log(`\n[${entry.step}] ${entry.type}: ${entry.text}`);
    else
      console.log(
        `\n[${entry.step}] ${entry.parent ? "  " : ""}${entry.tool} (${entry.by}, ${entry.status}) ${JSON.stringify(entry.input)}\n→ ${entry.result}`,
      );
  }
  console.log(`\n${stop} after ${steps.length} steps, ${(ms / 1000).toFixed(1)} s, ${JSON.stringify(tokens)}`);
  for (const error of errors) console.log(`error: ${error}`);
}

async function rig() {
  const own = [
    "box.ts",
    "live.ts",
    "play.ts",
    "relay.ts",
    "simulate.ts",
    "standin.ts",
    "transcript.ts",
    "twin.ts",
    "wire.ts",
    "world.ts",
  ];
  const nested = await Promise.all(
    ["box", "lab"].map(async (dir) =>
      (await readdir(path.join(import.meta.dir, dir), { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(import.meta.dir, path.join(entry.parentPath, entry.name))),
    ),
  );
  const hash = createHash("sha256").update((await $`opencode --version`.quiet().text()).trim());
  for (const file of [...own, ...nested.flat()].toSorted())
    hash.update(`${file}\0`).update(await Bun.file(path.join(import.meta.dir, file)).bytes());
  return hash.digest("hex").slice(0, 10);
}

function trial(of: Case, steps: number): Trial {
  const { id, kind, rule, setup, input, pass, fail, checks, agent, role, scope, focus, dir, title, loaded, at } = of;
  const sent = input.from === "tool" ? { tool: input.tool, args: input.args } : {};
  return {
    id,
    kind,
    rule,
    setup,
    pass,
    fail,
    input: input.text,
    checks: checks.map((line) => line.replace(/^\s*-\s+/, "")),
    loaded,
    frame: {
      agent,
      role,
      scope,
      focus,
      dir,
      title,
      steps,
      ...(loaded.length && { loaded }),
      ...(at && { at }),
      ...sent,
    },
  };
}

const label = ({ from, id, commit, patch }: Copy) =>
  `${from}${commit ? ` (${commit.slice(0, 8)})` : ""}${patch ? ` with ${path.basename(patch)}` : ""}, copy ${id}`;

async function read(files: string[]): Promise<Case[]> {
  const cases = await Promise.all(files.map(load));
  const known = await moments(cases.filter(({ at }) => !at).map(({ source }) => source));
  return cases.map((of) => ({ ...of, at: of.at ?? known.get(of.source) }));
}

const efforts = ["low", "medium", "high", "xhigh", "max"];

function opusAt(effort?: string) {
  if (effort === undefined) return opus;
  if (!efforts.includes(effort)) throw new Error(`${effort} is not one of ${efforts.join(", ")}`);
  return opus.replace(/#.*/, `#${effort}`);
}

function meter() {
  const db = new Database(path.join(homedir(), ".local/share/opencode/opencode.db"), { readonly: true });
  const price = pricing(db, new Date().toISOString().slice(0, 10));
  db.close();
  return ({ model, tokens }: Transcript) => {
    const { providerID, id } = parse(model);
    const { estimate_usd, unpriced_tokens } = price(providerID, id, {
      input_tokens: tokens.input,
      output_tokens: tokens.output,
      reasoning_tokens: tokens.reasoning,
      cache_read_tokens: tokens.read,
      cache_write_tokens: tokens.write,
    });
    return unpriced_tokens ? undefined : estimate_usd;
  };
}

type Flags = {
  a: string;
  b: string;
  patch?: string;
  effortA?: string;
  effortB?: string;
  cogikyo?: string;
  cogikyoB?: string;
  cases: string[];
  host: string;
  steps: number;
  repeats: number;
  parallel: number;
};

async function start(copy: Copy, of: Case) {
  const { context } = await capture({ copy, case: { ...of, loaded: [] } });
  const { system, messages, tools } = context;
  return JSON.stringify([system, messages, tools]).replaceAll(/\b(ses|msg|toolu)_\w+/g, "$1");
}

async function changes(a: Copy, b: Copy, of: Case) {
  const [before, after] = await Promise.all([start(a, of), start(b, of)]);
  if (before !== after) return undefined;
  const [old, now] = await Promise.all([shelf(a, of.dir), shelf(b, of.dir)]);
  return [...new Set([...old.keys(), ...now.keys()])].filter((id) => old.get(id) !== now.get(id));
}

async function survive<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Lost || error instanceof Spent)) throw error;
    console.log(`${error.message}; playing again`);
    return survive(work);
  }
}

async function split({ plan, pairs }: Result) {
  const paid = async (on: "a" | "b") => {
    const counts = new Map<string, number>();
    for (const { trial, [on]: runs } of pairs)
      for (const { n, at } of runs) {
        const saved = new Bun.Glob(`${plan[on].id}/${trial.id}.*/*/${n}.json`);
        for await (const file of saved.scan({ cwd: path.join(store, "runs", plan.rig), absolute: true })) {
          const run = await Bun.file(file).json();
          if (run.at === at) counts.set(run.account, (counts.get(run.account) ?? 0) + 1);
        }
      }
    return counts;
  };
  const [a, b] = [await paid("a"), await paid("b")];
  if (new Set([...a.keys(), ...b.keys()]).size < 2) return "";
  const list = (counts: typeof a) => [...counts].map(([id, count]) => `${count} on ${id}`).join(", ");
  return `\nThese plays used two accounts with the same model: A ${list(a)}; B ${list(b)}.\n`;
}

async function compare(flags: Flags) {
  const { a, b, patch, cogikyo, cogikyoB, cases: files, host, steps, repeats, parallel } = flags;
  const [modelA, modelB] = [opusAt(flags.effortA), opusAt(flags.effortB)];
  const cost = meter();
  const cases = new Map<string, Case>();
  for (const of of await read(files)) {
    if (cases.has(of.id)) throw new Error(`${of.file}: id ${of.id} is used twice`);
    cases.set(of.id, of);
  }
  const first = await materialize({ from: a, cogikyo });
  const copies = { a: first, b: await materialize({ from: b, patch, cogikyo: cogikyoB ?? first.cogikyo }) };
  console.log(`Frozen cogikyo files: ${first.cogikyo}. To resume after they change, pass that as --cogikyo.`);
  const twins = copies.a.id === copies.b.id && modelA === modelB;
  const sides = {
    a: { id: copies.a.id, label: label(copies.a), model: modelA },
    b: { id: twins ? `${copies.b.id}-b` : copies.b.id, label: label(copies.b), model: modelB },
  };
  const looks = new Map<string, ReturnType<typeof changes>>();
  const look = (of: Case) => {
    const { agent, role, focus, dir } = of;
    const key = JSON.stringify([agent, role, focus, dir]);
    const looking = looks.get(key) ?? changes(copies.a, copies.b, of);
    looks.set(key, looking);
    return looking;
  };
  const trials = await Promise.all(
    [...cases.values()].map(async (of) => ({
      ...trial(of, steps),
      ...(copies.a.id !== copies.b.id && { changed: await look(of) }),
    })),
  );
  let halted: Halt | undefined;
  const watch = async <T>(work: () => Promise<T>) => {
    if (halted) throw halted;
    try {
      return await work();
    } catch (error) {
      if (error instanceof Halt) halted ??= error;
      throw error;
    }
  };
  const spoiled = (line: string) => halted !== undefined && line.endsWith(halted.message);
  const result = await collect({
    store,
    rig: await rig(),
    trials,
    ...sides,
    judge: { model: judge, ask: (system, prompt) => watch(async () => ask(host, judge, system, prompt)) },
    repeats,
    parallel,
    tell: (line) => void (spoiled(line) || console.log(line)),
    play: ({ id }, side) =>
      watch(async () => {
        const copy = side === sides.a ? copies.a : copies.b;
        const played = await survive(() => playLive({ copy, case: cases.get(id)!, model: side.model, steps, host }));
        const file = path.join(store, "transcripts", `${id}.${played.sessionID}.json`);
        await Bun.write(file, JSON.stringify(played, null, 2));
        const late = played.stop === "timeout";
        const failed = late
          ? stops.timeout
          : played.stop === "failed"
            ? played.errors.join("; ") || "the turn failed"
            : undefined;
        const { started, account, ms, tokens } = played;
        const spent = { ms, output: tokens.output + tokens.reasoning, cost: cost(played) };
        return { view: view(played), at: Date.parse(started), account, spent, late, ...(failed && { failed }) };
      }),
  });
  const failures = result.failures.filter(({ line }) => !spoiled(line));
  const { text: graded } = report({ ...result, failures, stopped: result.stopped && !halted });
  const text = graded + (await split(result));
  const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
  const file = path.join(store, "reports", `${stamp}.md`);
  await mkdir(path.dirname(file), { recursive: true });
  await Bun.write(file, halted ? `${text}\nStopped: ${halted.message}\n` : text);
  console.log(`\n${text}\nSaved ${file}`);
  if (halted) throw halted;
}

async function check(file: string, host: string) {
  const of = await load(file);
  const real = await turn(of.source, of.input.text).catch((error: Error) => error.message);
  if (typeof real === "string") return `--  ${of.id}: nothing to compare with (${real})`;
  const standard = trial(of, limit);
  // A failed check would hide whether the judge caught the original mistake.
  const checks = of.kind === "keep" ? standard.checks : [];
  const { mark, why } = await grade({ ...standard, checks }, real, (system, prompt) =>
    ask(host, judge, system, prompt),
  );
  return mark === (of.kind === "keep" ? "pass" : "fail")
    ? `ok  ${of.id}`
    : `BAD ${of.id}: ${of.kind} case marked ${mark}. ${why}`;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    copy: { type: "string" },
    case: { type: "string" },
    mock: { type: "string" },
    steps: { type: "string", default: String(limit) },
    live: { type: "boolean", default: false },
    host: { type: "string" },
    a: { type: "string" },
    b: { type: "string" },
    "patch-b": { type: "string" },
    "effort-a": { type: "string" },
    "effort-b": { type: "string" },
    cogikyo: { type: "string" },
    "cogikyo-b": { type: "string" },
    cases: { type: "string", multiple: true },
    repeats: { type: "string", default: "6" },
    parallel: { type: "string", default: "2" },
  },
});
const [command, ...rest] = positionals;

for (const name of ["SIGINT", "SIGTERM"] as const)
  process.once(name, () => cease.abort(new Halt(`stopped by ${name}`)));

async function hosted() {
  if (!values.host) throw new Halt(await invite());
  return values.host;
}

function need<T>(value: T | undefined, flag: string): T {
  if (value === undefined) throw new Error(`${command} needs --${flag}\n${usage}`);
  return value;
}

const blank = path.join(scratch, "blank.md");
const simplest = `---\nid: blank\nkind: keep\nmodels: [any]\nagent: collab\nsource: none\nera: current\nrule: none\n---\n\n## Setup\n\nNothing yet.\n\n## Input\n\nHello.\n\n## Pass\n\nAny.\n\n## Fail\n\nNone.\n`;

try {
  if (command === "play") {
    const copy = await materialize({ from: need(values.copy, "copy") });
    const [of] = await read([need(values.case, "case")]);
    const options = { copy, case: of!, steps: Number(values.steps) };
    const host = values.live ? await hosted() : "";
    const script = values.mock ? await Bun.file(values.mock).json() : undefined;
    const played = values.live
      ? await survive(() => playLive({ ...options, host }))
      : await play({ ...options, script });
    print(played);
    const file = path.join(scratch, "transcripts", `${played.case}.${played.sessionID}.json`);
    await Bun.write(file, JSON.stringify(played, null, 2));
    console.log(`Saved ${file}`);
  } else if (command === "prompt") {
    if (!values.case) await Bun.write(blank, simplest);
    const copy = await materialize({ from: need(values.copy, "copy") });
    const taken = await capture({ copy, case: await load(values.case ?? blank) });
    const file = path.join(scratch, "prompts", `${copy.id}.json`);
    await Bun.write(file, JSON.stringify(taken, null, 2));
    console.log(`Saved ${file}, ${JSON.stringify(taken.request).length} characters`);
  } else if (command === "check") {
    const files = [...need(values.cases, "cases"), ...rest];
    const host = await hosted();
    await guard();
    await Promise.all(files.map(async (file) => console.log(await check(file, host))));
  } else if (command === "compare")
    await compare({
      a: need(values.a, "a"),
      b: need(values.b, "b"),
      patch: values["patch-b"],
      effortA: values["effort-a"],
      effortB: values["effort-b"],
      cogikyo: values.cogikyo,
      cogikyoB: values["cogikyo-b"],
      steps: Number(values.steps),
      cases: [...need(values.cases, "cases"), ...rest],
      host: await hosted(),
      repeats: Number(values.repeats),
      parallel: Math.min(most, Number(values.parallel)),
    });
  else throw new Error(usage);
} catch (error) {
  if (!(error instanceof Halt)) throw error;
  console.error(`Stopped: ${error.message}`);
  process.exitCode = 1;
} finally {
  await finish();
  await shut();
}
// Interrupted plays can leave timers running.
process.exit();
