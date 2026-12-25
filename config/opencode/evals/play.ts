import { ascending, descending } from "@opencode/schema/identifier";
import { propose, type Role } from "../plugins/sessions/roles.ts";
import { type Box, open, type Player } from "./box.ts";
import type { Copy } from "./copy.ts";
import { type Captured, reply, type Turn } from "./relay.ts";
import { build } from "./transcript.ts";
import type { Case, Role as Named, Stop, Transcript } from "./types.ts";
import { type Listed, resume, type World } from "./wire.ts";
import { standard } from "./world.ts";

const roles: Record<Named, Role> = { owner: "owner", pm: "coordinator", contributor: "task", maintainer: "ongoing" };
export const limit = 20;
export const opus = "anthropic-personal/claude-opus-5-6#xhigh";

export class Halt extends Error {}

const boxes = new Map<string, Promise<Box>>();
const deaths = new Map<string, number[]>();

export function boxed(copy: Copy) {
  const running = boxes.get(copy.dir);
  if (running) return running;
  const box = open(copy);
  boxes.set(copy.dir, box);
  const died = (reason: Error) => {
    if (boxes.get(copy.dir) !== box) return;
    boxes.delete(copy.dir);
    const now = Date.now();
    const recent = [...(deaths.get(copy.dir) ?? []), now].filter((at) => now - at < 10 * 60_000);
    deaths.set(copy.dir, recent);
    if (recent.length < 3) return;
    const halt = Promise.reject(new Halt(`one copy's box died three times in ten minutes; last, ${reason.message}`));
    halt.catch(() => {});
    boxes.set(copy.dir, halt);
  };
  box.then(({ lost }) => lost.addEventListener("abort", () => died(lost.reason)), died);
  return box;
}

export async function shelf(copy: Copy, dir: string) {
  const box = await boxed(copy);
  await box.enter(dir);
  const skills: { id: string; content: string }[] = await box.api("GET", "skill", undefined, dir);
  return new Map(skills.map(({ id, content }) => [id, content]));
}

export async function shut() {
  const started = await Promise.allSettled(boxes.values());
  boxes.clear();
  await Promise.all(started.flatMap((box) => (box.status === "fulfilled" ? [box.value.close()] : [])));
}

export function parse(model: string) {
  const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(model) ?? [];
  if (!providerID || !id) throw new Error(`play: ${model} is not provider/model#effort`);
  return { providerID, id, ...(variant && { variant }) };
}

type Ref = ReturnType<typeof parse>;
export type Log = {
  call: Parameters<World>[0];
  by: "stub" | "real" | "simulated";
  result?: string;
  failed: boolean;
  at: number;
  ms: number;
}[];

async function load({ copy }: Box, of: Case) {
  if (!of.loaded.length) return [];
  const tools = of.loaded.map((id) => ({ name: "skill", input: { id } }));
  const { messages } = await run({ copy, case: { ...of, loaded: [] }, script: [{ tools }] });
  const calls = messages.flatMap(({ content }: any) => content ?? []).filter(({ type }: any) => type === "tool");
  for (const [i, id] of of.loaded.entries())
    if (calls[i]?.state.status !== "completed")
      throw new Error(`${of.file}: loaded skill ${id}: ${calls[i]?.state.error?.message ?? "no answer"}`);
  return calls;
}

function history({ agent, setup, input }: Case, model: Ref, skills: unknown[]) {
  const created = Date.now();
  const checkpoint = {
    id: `msg_${ascending()}`,
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: setup,
    time: { created },
  };
  const time = { created, completed: created };
  const turn = (content: unknown[]) => ({
    id: `msg_${ascending()}`,
    type: "assistant",
    agent,
    model,
    content,
    finish: "tool-calls",
    time,
  });
  const before = [checkpoint, ...(skills.length ? [turn(skills)] : [])];
  if (input.from === "user") return before;
  const state = { status: "completed", input: input.args, content: [{ type: "text", text: input.text }] };
  const call = { type: "tool", id: `toolu_${ascending()}`, name: input.tool, state, time: { ...time, ran: created } };
  return [...before, turn([call])];
}

export async function seat(box: Box, of: Case, model: Ref) {
  await box.enter(of.dir);
  const skills = await load(box, of);
  const sessionID = `ses_${descending()}`;
  const now = Date.now();
  const api = (method: string, route: string, body?: unknown) => box.api(method, route, body, of.dir);
  const messages = history(of, model, skills);
  await api("POST", "experimental/session/import", {
    info: {
      id: sessionID,
      projectID: "global",
      title: of.title,
      agent: of.agent,
      model,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now, updated: now },
      location: { directory: of.dir },
    },
    messages,
    location: { directory: of.dir },
  });
  const rpc = async (method: string, input: unknown) => (await api("POST", `rpc/${method}`, { input })).output;
  if (of.role && of.scope) {
    const next = propose(sessionID, roles[of.role], of.scope);
    const saved = await rpc("sessions/setRole", { sessionID, title: of.title, current: null, next });
    if (saved !== "saved") throw new Error(`${of.file}: scope can't be assigned (${saved}); check its length and case`);
    await api("POST", `session/${sessionID}/model`, { model });
  }
  if (of.focus) await rpc("focus/set", { sessionID, on: true });
  return { sessionID, api, seeded: new Set(messages.map(({ id }) => id)) };
}

type Seat = Awaited<ReturnType<typeof seat>>;

export const begin = ({ sessionID, api }: Seat, { input }: Case) =>
  input.from === "user"
    ? api("POST", `session/${sessionID}/prompt`, { text: input.text })
    : api("POST", `session/${sessionID}/synthetic`, { text: "Continue.", metadata: { [resume]: true } });

async function settle({ sessionID, api }: Seat, busy: () => boolean, deadline: number): Promise<Stop | undefined> {
  let quiet = Date.now();
  let idle = false;
  const waiting = (async () => {
    while (!idle) {
      await api("POST", `experimental/session/${sessionID}/wait`);
      idle = (await api("GET", `session/${sessionID}`)).time.idle !== undefined;
      if (!idle) await Bun.sleep(20);
    }
  })();
  const halt = async (stop: Stop) => {
    await api("POST", `session/${sessionID}/interrupt`);
    await waiting;
    return stop;
  };
  for (;;) {
    await Promise.race([waiting, Bun.sleep(250)]);
    if (idle) return undefined;
    if (Date.now() > deadline) return halt("timeout");
    if (busy()) quiet = Date.now();
    else if (Date.now() - quiet > 3000 && (await api("GET", `session/${sessionID}/form`)).length) return halt("asked");
  }
}

export type Options = {
  copy: Copy;
  case: Case;
  model?: string;
  steps?: number;
  timeout?: number;
  script?: Turn[];
};

export type Seen = {
  agent: string;
  model: Ref;
  system: unknown[];
  messages: unknown[];
  tools: Record<string, unknown>;
  options: unknown;
  inventory: Listed[];
};

type Take = { log: Log; requests: Captured[]; contexts: Seen[]; steps: number; over: boolean; busy: number };

function player(
  { script = [], steps = limit, world }: { script?: Turn[]; steps?: number; world: World },
  take: Take,
): Player {
  const during = async <T>(work: Promise<T>) => {
    take.busy++;
    return work.finally(() => take.busy--);
  };
  return {
    model: (kind, request) =>
      during(
        (async () => {
          const text = await request.text();
          const turn =
            kind === "primary" ? script[take.requests.filter((sent) => sent.kind === kind).length] : undefined;
          const body = JSON.parse(text);
          take.requests.push({ at: Date.now(), kind, headers: Object.fromEntries(request.headers), body });
          return reply(turn, body, text.length);
        })(),
      ),
    tool: (call, real) =>
      during(
        (async () => {
          const verdict = await world(call, real);
          const at = Date.now();
          let entry = take.log.find((made) => made.call.id === call.id);
          if (!entry) take.log.push((entry = { call, by: verdict.by, failed: false, at, ms: 0 }));
          entry.by = verdict.by;
          entry.ms = at - entry.at;
          if (verdict.by !== "real") {
            entry.failed = "error" in verdict.said;
            entry.result = "error" in verdict.said ? verdict.said.error : verdict.said.text;
          } else if (real) Object.assign(entry, { result: real.text, failed: real.failed });
          return verdict;
        })(),
      ),
    context: (seen) => void take.contexts.push(seen as Seen),
    step: () => (take.over = ++take.steps > steps),
  };
}

async function run(options: Options) {
  const { copy, case: of, model = opus, timeout = 600_000 } = options;
  const box = await boxed(copy);
  const take: Take = { log: [], requests: [], contexts: [], steps: 0, over: false, busy: 0 };
  const seated = await seat(box, of, parse(model));
  const { sessionID, api } = seated;
  const world = standard(of);
  box.players.set(sessionID, player({ ...options, world }, take));
  const started = Date.now();
  try {
    await begin(seated, of);
    const halted = await settle(seated, () => take.busy > 0, started + timeout);
    const ms = Date.now() - started;
    const { info, messages } = await api("GET", `experimental/session/${sessionID}/export`);
    return {
      take,
      info,
      started,
      ms,
      halted,
      messages: messages.filter(({ id }: { id: string }) => !seated.seeded.has(id)),
    };
  } finally {
    box.players.delete(sessionID);
  }
}

export async function play(options: Options): Promise<Transcript> {
  const { copy, case: of, model = opus } = options;
  const { take, info, started, ms, halted, messages } = await run(options);
  const stop = halted ?? (take.over ? "steps" : info.outcome === "succeeded" ? "ended" : "failed");
  const { id, tree, from, commit, patch } = copy;
  return {
    case: of.id,
    copy: { id, tree, from, commit, patch },
    model,
    sessionID: info.id,
    started: new Date(started).toISOString(),
    ms,
    stop,
    ...build(messages, take.log),
  };
}

export type Capture = { context: Seen; request: Record<string, unknown>; headers: Record<string, string> };

export async function capture({ copy, case: of, model }: Pick<Options, "copy" | "case" | "model">): Promise<Capture> {
  const { take } = await run({ copy, case: of, model, steps: 1 });
  const sent = take.requests.find(({ kind }) => kind === "primary");
  const [context] = take.contexts;
  if (!sent || !context) throw new Error(`${of.file}: the session sent no request`);
  return { context, request: sent.body, headers: sent.headers };
}
