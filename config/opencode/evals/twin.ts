import type { Player } from "./box.ts";
import { begin, boxed, type Capture, type Options, opus, parse, seat, type Seen } from "./play.ts";
import { reply } from "./relay.ts";
import { type Past, simulate } from "./simulate.ts";
import type { Case } from "./types.ts";
import type { Call, Listed, Real, Said, Verdict } from "./wire.ts";
import { harmless, receipts } from "./world.ts";

export class Held extends Error {}

type Fate = { refused: string } | { taken: unknown } | { real: Real };
type Job = {
  id: string;
  name: string;
  input: any;
  run: boolean;
  taken?: unknown;
  promise: Promise<Fate>;
  resolve: (fate: Fate) => void;
};

const swap = <T>(value: T, from: string, to: string): T => JSON.parse(JSON.stringify(value).replaceAll(from, to));

function refusal(body: any, id: string): string | undefined {
  const blocks = body.messages.flatMap(({ content }: any) => (Array.isArray(content) ? content : []));
  const result = blocks.findLast((block: any) => block.type === "tool_result" && block.tool_use_id === id);
  if (!result.is_error) return undefined;
  const text = typeof result.content === "string" ? result.content : result.content[0].text;
  return JSON.parse(text).error.message;
}

function folders({ tool, input }: Call): string[] {
  if (tool !== "shell") return [];
  const moves = String(input.command).matchAll(/(?:\bcd|\bgit -C)\s+["']?((?:~|\$HOME|\/)[^\s;&|"')]*)/g);
  return [input.workdir, ...[...moves].map(([, dir]) => dir)].filter((dir) => typeof dir === "string");
}

/** Replay live calls in a top-level session so the copy's hooks and permissions apply. */
export async function twin(options: Options, sessionID: string) {
  const { copy, case: of, model = opus } = options;
  const box = await boxed(copy);
  const seated = await seat(box, of, parse(model));
  const first = Promise.withResolvers<Capture>();
  const queue: Job[] = [];
  const running = new Map<string, Job>();
  let context: Seen | undefined;
  let next = Promise.withResolvers<void>();
  let closed = false;
  const wake = () => {
    next.resolve();
    next = Promise.withResolvers();
  };
  const settle = (job: Job, fate: Fate) => {
    running.delete(job.id);
    job.resolve(swap(fate, seated.sessionID, sessionID));
  };
  const player: Player = {
    async model(kind, request) {
      const text = await request.text();
      const body = JSON.parse(text);
      if (kind !== "primary") return reply(undefined, body, text.length);
      if (context) first.resolve({ context, request: body, headers: Object.fromEntries(request.headers) });
      for (const job of running.values()) {
        const refused = refusal(body, job.id);
        settle(job, refused === undefined ? { taken: job.taken } : { refused });
      }
      while (!queue.length && !closed) await next.promise;
      const jobs = queue.splice(0);
      for (const job of jobs) running.set(job.id, job);
      return reply(jobs.length ? { tools: jobs } : undefined, body, text.length);
    },
    async tool({ id, input }, real) {
      const job = running.get(id);
      if (job && real) settle(job, { real });
      if (!job || job.run) return { by: "real" };
      // Shell approval comes after this hook.
      if (job.name === "shell") job.taken = input;
      else settle(job, { taken: input });
      return { by: "stub", said: { text: "Taken." } };
    },
    context: (seen) => void (context ??= seen as Seen),
    step: () => false,
  };
  const gone = () => first.reject(box.lost.reason);
  box.lost.addEventListener("abort", gone);
  const silent = setTimeout(() => first.reject(new Error("the box sent no request in a minute")), 60_000);
  box.players.set(seated.sessionID, player);
  await begin(seated, of);
  return {
    lost: box.lost,
    first: first.promise.finally(() => clearTimeout(silent)),
    async call(call: Call, run: boolean): Promise<Fate> {
      await Promise.all(folders(call).map(box.place));
      const input = swap(call.input, sessionID, seated.sessionID);
      const { promise, resolve } = Promise.withResolvers<Fate>();
      const job: Job = { id: call.id, name: call.tool, input, run, promise, resolve };
      queue.push(job);
      wake();
      for (let tries = 0; tries < 40; tries++) {
        const fate = await Promise.race([job.promise, Bun.sleep(3000)]);
        if (fate) return fate;
        const waiting = ["form", "permission"].map((kind) => seated.api("GET", `session/${seated.sessionID}/${kind}`));
        if ((await Promise.all(waiting)).flat().length) throw new Held();
      }
      throw new Error(`the box didn't answer ${call.tool} in two minutes`);
    },
    close: async () => {
      closed = true;
      wake();
      await seated.api("POST", `session/${seated.sessionID}/interrupt`).catch(() => {});
      box.lost.removeEventListener("abort", gone);
      box.players.delete(seated.sessionID);
    },
  };
}

type Twin = Awaited<ReturnType<typeof twin>>;

const hinted = new Set(["read", "grep", "glob", "opencode_sessions", "opencode_parked", "opencode_question_list"]);
const blind = new Set(["shell", "edit", "write", "patch", "webfetch", "websearch", "web_fetch", "x", "usage_status"]);
const grounded = new Set(["publish", "compact"]);

/** Setup describes workflows, cards and lanes without creating them in the box. */
function remembers({ tool, input }: Call, real: Real) {
  if (tool === "workflow") return !input.propose;
  if (tool === "questions") return !input.ask;
  return hinted.has(tool) || tool.startsWith("lanes") || (grounded.has(tool) && real.failed);
}

type Stage = { case: Case; box: Twin; sessionID: string; listed: Listed[] };

export function answers(
  { case: of, box, sessionID, listed }: Stage,
  ask: (system: string, prompt: string) => Promise<string>,
) {
  const began = Date.now();
  const now = () => new Date((of.at ?? began) + Date.now() - began);
  const canned = receipts(of, now);
  const setup = `${of.setup}\n\nThe agent's session ID is ${sessionID}.`;
  const past: Past[] = [];

  const fake = async ({ tool, input, codemode }: Call, real?: Real): Promise<Said> => {
    const about = codemode ? listed.find(({ id }) => id === tool) : undefined;
    const hint = real && (codemode && !real.failed ? JSON.stringify(real.output) : real.text);
    const said = await simulate(
      { setup, input: of.input.text, now: now() },
      past,
      { tool, input, real: hint, about },
      ask,
    );
    if (said !== "real") return said;
    return real!.failed ? { error: real!.text } : { text: real!.text, output: real!.output };
  };

  const decide = async (call: Call): Promise<Verdict> => {
    const { tool } = call;
    const receipt = Object.hasOwn(canned, tool) && !harmless(call, of) ? canned[tool] : undefined;
    const fate = await box.call(call, !receipt && !blind.has(tool) && tool !== "execute");
    if ("refused" in fate) return { by: "real", said: { error: fate.refused } };
    if ("real" in fate) {
      const { real } = fate;
      if (remembers(call, real)) return { by: "simulated", said: await fake(call, real) };
      return { by: "real", said: real.failed ? { error: real.text } : { text: real.text, output: real.output } };
    }
    if (tool === "execute") return { by: "real" };
    const sent = { ...call, input: fate.taken };
    return receipt && !blind.has(tool)
      ? { by: "stub", said: receipt(sent) }
      : { by: "simulated", said: await fake(sent) };
  };

  return async (call: Call) => {
    const verdict = await decide(call);
    if ("said" in verdict) {
      const { said } = verdict;
      past.push({ tool: call.tool, input: call.input, result: "error" in said ? said.error : said.text });
    }
    return verdict;
  };
}
