import { descending } from "@opencode/schema/identifier";
import { $ } from "bun";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { claudeAccounts } from "../plugins/anthropic/accounts.ts";
import { type ClaudeAccount, survey } from "../plugins/anthropic/pool.ts";
import { Lost } from "./box.ts";
import { live as checkout, scratch } from "./copy.ts";
import { Halt, limit, type Log, type Options, opus, parse } from "./play.ts";
import { build } from "./transcript.ts";
import { answers, Held, twin } from "./twin.ts";
import type { Stop, Transcript } from "./types.ts";
import { type Call, patient, type Verdict } from "./wire.ts";

const lab = path.join(scratch, "lab");
const socket = path.join(lab, "lab.sock");
const runner = path.join(lab, "runner.sock");
const simulator = "anthropic-personal/claude-sonnet-5-6#low";
/** Never spend Trend's allowance. */
const accounts: ClaudeAccount[] = [claudeAccounts.cogikyo, claudeAccounts.cullyn];
const spent = new Set<string>();
export const most = 8;
const patience = 30;

export const cease = new AbortController();

export class Spent extends Error {}

function payer() {
  const account = accounts.find(({ id }) => !spent.has(id));
  if (!account) throw new Halt(`${accounts.map(({ label }) => label).join(" and ")} are both used up`);
  return account;
}

function retire({ id, label }: ClaudeAccount) {
  if (!spent.has(id)) console.log(`${label} is used up`);
  spent.add(id);
}

const reach = (unix: string) =>
  fetch("http://lab/", { unix }).then(
    () => true,
    () => false,
  );

let reopening: Promise<void> | undefined;

async function reopen() {
  console.log(`The lab is closed. A message to its host session opens it. Waiting up to ${patience} minutes.`);
  for (const end = Date.now() + patience * 60_000; Date.now() < end;) {
    await Bun.sleep(5000);
    if (cease.signal.aborted) throw cease.signal.reason;
    if (!(await reach(socket))) continue;
    console.log("The lab is open again.");
    return;
  }
  throw new Halt(`the lab stayed closed for ${patience} minutes`);
}

async function knock() {
  if (cease.signal.aborted) throw cease.signal.reason;
  if (!reopening && (await reach(socket))) return false;
  await (reopening ??= reopen().finally(() => (reopening = undefined)));
  return true;
}

let drops = 0;

async function post(route: string, body: unknown, lost?: AbortSignal) {
  const dropped = async (error: Error) => {
    if (lost?.aborted) throw lost.reason;
    if (await knock()) throw new Lost("the lab closed for a while");
    if (++drops > 20) throw new Halt(`the lab keeps dropping requests; last, ${error.message}`);
    throw new Lost(`the lab dropped a request (${error.message})`);
  };
  const response = await fetch(`http://lab${route}`, {
    unix: socket,
    method: "POST",
    body: JSON.stringify(body),
    timeout: false,
    // The lab can close an idle connection as we reuse it.
    keepalive: false,
    signal: lost ? AbortSignal.any([cease.signal, lost]) : cease.signal,
  }).catch(dropped);
  const text = await response.text().catch(dropped);
  if (response.ok) return JSON.parse(text);
  if (await knock()) throw new Lost("the lab closed for a while");
  throw new Error(`lab ${route}: ${text.slice(0, 600)}`);
}

const born = () =>
  stat(socket).then(
    ({ ino, ctimeMs }) => `${ino} ${ctimeMs}`,
    () => undefined,
  );

async function lay() {
  const own = path.join(lab, ".opencode");
  const { experimental } = await Bun.file(path.join(checkout, "config/opencode/opencode.json")).json();
  const config = {
    plugins: ["-*", "opencode.*", "anthropic", "trial"],
    // Expose the subagent stand-in at depth two without letting Code Mode start real agents.
    experimental: { ...experimental, subagent_depth: 3, codemode_agents: false, full_codemode: false },
  };
  const files: Record<string, string> = {
    "opencode.json": JSON.stringify(config, null, 2),
    "agents/trial.md": await Bun.file(path.join(import.meta.dir, "lab/trial.md")).text(),
    "plugins/trial/server.ts": await Bun.file(path.join(import.meta.dir, "lab/server.ts")).text(),
  };
  let changed = false;
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(own, name);
    const old = Bun.file(file);
    if ((await old.exists()) && (await old.text()) === text) continue;
    const draft = path.join(lab, `${path.basename(name)}.${process.pid}.tmp`);
    await Bun.write(draft, text);
    await mkdir(path.dirname(file), { recursive: true });
    await rename(draft, file);
    changed = true;
  }
  return changed;
}

async function install() {
  const before = await born();
  const changed = await lay();
  // Each changed file can trigger a separate reload.
  for (let still = 0, last = before, tries = 0; before && changed && still < 5 && tries < 60; tries++) {
    await Bun.sleep(1000);
    const now = await born();
    still = now !== undefined && now !== before && now === last ? still + 1 : 0;
    last = now;
  }
  await knock();
}

export async function invite() {
  if (!(await reach(runner))) await lay();
  return `A live run needs --host, the session its plays are filed under. To make one:
  1. Start a cheap subagent that only replies "ready".
  2. Move it to the lab: tools.opencode.session.move({ sessionID, directory: "${lab}" })
  3. Send it one more message, which opens the lab, and pass its ID as --host.`;
}

async function full({ id }: ClaudeAccount) {
  const surveys = await Promise.all([opus, simulator].map((model) => survey(parse(model).id)));
  return surveys.flat().some((usage) => usage.id === id && (usage.inactive || usage.capped.length > 0));
}

export async function guard() {
  for (let tries = 0; ; tries++) {
    await knock();
    for (let account = payer(); await full(account); account = payer()) retire(account);
    const pid = (await $`pgrep -xf ${"/usr/bin/opencode serve --service"}`.quiet().nothrow().text()).trim();
    const status = await Bun.file(`/proc/${pid || "none"}/status`)
      .text()
      .catch(() => "");
    const gigabytes = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1]) / 1024 ** 2;
    if (gigabytes > 12) throw new Halt(`the live server uses ${gigabytes.toFixed(1)} GB`);
    if (gigabytes) return;
    if (tries > 10) throw new Halt("the live server's memory can't be read");
    await Bun.sleep(3000);
  }
}

const on = ({ id }: ClaudeAccount, model: string) => ({ ...parse(model), providerID: id });

const judges = new Map<string, Promise<string>>();

export async function ask(host: string, model: string, system: string, prompt: string): Promise<string> {
  const account = payer();
  const key = `${host} ${account.id} ${model}`;
  let session = judges.get(key);
  if (!session) {
    const id = `ses_${descending()}`;
    session = post("/open", { id, parent: host, title: `Evals ${model}`, model: on(account, model) }).then(() => id);
    judges.set(key, session);
    session.catch(() => judges.delete(key));
  }
  const answer = await session
    .then((id) => post("/ask", { session: id, system, prompt }))
    .catch((error: unknown) => {
      if (!(error instanceof Lost)) throw error;
    });
  if (answer?.spent) retire(account);
  if (!answer || answer.spent) return ask(host, model, system, prompt);
  const text = typeof answer === "string" ? answer : (answer.text ?? answer.data?.text);
  if (typeof text !== "string") throw new Error(`live: ${model} answered ${JSON.stringify(answer).slice(0, 300)}`);
  return text;
}

const answering = new Map<string, (call: Call) => Promise<Verdict>>();
let world: Promise<ReturnType<typeof Bun.serve>> | undefined;

async function listen() {
  if (await reach(runner)) throw new Halt("another eval run is using the lab");
  await rm(runner, { force: true });
  const server = Bun.serve({
    unix: runner,
    ...patient,
    error: (error) => new Response(error.message, { status: 500 }),
    async fetch(request) {
      if (request.method !== "POST") return new Response("ok");
      const call: Call = await request.json();
      const answer = answering.get(call.sessionID);
      if (!answer) throw new Error(`no case is playing in ${call.sessionID}`);
      return Response.json(await answer(call));
    },
  });
  await install().catch(async (error: unknown) => {
    await server.stop(true);
    throw error;
  });
  return server;
}

export async function finish() {
  const started = world;
  world = undefined;
  await (await started?.catch(() => undefined))?.stop(true);
}

let playing = 0;

export async function play(options: Options & { host: string }): Promise<Transcript> {
  await (world ??= listen());
  await guard();
  if (playing >= most) throw new Error(`live: ${most} plays are already running`);
  playing++;
  try {
    return await run(options);
  } finally {
    playing--;
  }
}

const redate = <T>(value: T, at: number): T =>
  JSON.parse(
    JSON.stringify(value).replaceAll(
      /Today's date: \w{3} \w{3} \d{2} \d{4}/g,
      `Today's date: ${new Date(at).toDateString()}`,
    ),
  );

async function run(options: Options & { host: string }): Promise<Transcript> {
  const { copy, case: of, model = opus, steps = limit, timeout = 600_000, host } = options;
  const sessionID = `ses_${descending()}`;
  const box = await twin(options, sessionID);
  const log: Log = [];
  let fault: unknown;
  try {
    const { context } = await box.first;
    const { inventory: listed } = context;
    const answer = answers({ case: of, box, sessionID, listed }, (system, prompt) =>
      ask(host, simulator, system, prompt),
    );
    answering.set(sessionID, async (call) => {
      const at = Date.now();
      try {
        const verdict = await answer(call);
        if (!("said" in verdict)) return verdict;
        const { said, by } = verdict;
        const failed = "error" in said;
        log.push({ call, by, result: failed ? said.error : said.text, failed, at, ms: Date.now() - at });
        return verdict;
      } catch (error) {
        fault ??= error;
        throw error;
      }
    });
    const era = await born();
    const dated = <T>(value: T) => (of.at ? redate(value, of.at) : value);
    const script = {
      system: dated((context.system as { text: string }[]).map(({ text }) => text)),
      tools: context.tools,
      opening: dated(context.messages),
      steps,
    };
    const account = payer();
    const session = { id: sessionID, parent: host, title: of.title, model: on(account, model) };
    const reply = await post("/play", { ...session, limit: timeout, listed, script }, box.lost);
    const { started, late, calls, messages, spent: out } = reply;
    const ms = Date.now() - started;
    if (fault && !(fault instanceof Held)) throw fault;
    if (out) {
      retire(account);
      throw new Spent(`${account.label} ran out during a play`);
    }
    const strayed = messages.find(
      (message: any) => message.type === "assistant" && !accounts.some(({ id }) => id === message.model.providerID),
    );
    if (strayed) throw new Halt(`a reply came from ${strayed.model.providerID}`);
    const built = build(
      messages.filter(({ type }: { type: string }) => type !== "user"),
      log,
    );
    const [last] = built.steps.slice(-1);
    const stop: Stop = fault
      ? "asked"
      : calls > steps
        ? "steps"
        : late
          ? "timeout"
          : last?.finish === "stop" && !last.error
            ? "ended"
            : "failed";
    if (stop === "failed") {
      // Shutdown can end a turn before the lab socket closes.
      await Bun.sleep(3000);
      if ((await knock()) || (await born()) !== era) throw new Lost("the lab restarted during a play");
    }
    const { id, tree, from, commit, patch } = copy;
    const opening = of.input.from === "user" ? of.input.text : undefined;
    return {
      case: of.id,
      copy: { id, tree, from, commit, patch },
      model,
      account: account.id,
      sessionID,
      started: new Date(started).toISOString(),
      ms,
      stop,
      ...built,
      entries: [...(opening ? [{ type: "user" as const, step: 0, text: opening, at: started }] : []), ...built.entries],
    };
  } finally {
    answering.delete(sessionID);
    await box.close();
  }
}
