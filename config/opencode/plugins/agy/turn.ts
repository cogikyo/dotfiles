import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Called, Listed } from "./bridge.ts";
import { forget, type Finished } from "./finish.ts";
import { Gate } from "./gate.ts";
import type { Meta, Plan, Returned } from "./history.ts";
import { add, closed, Session, type Block, type Result, type Start, type Update } from "./session.ts";
import { failed } from "./tools.ts";
import { Transcript } from "./transcript.ts";
import { Meter } from "./usage.ts";

export type Opening = Start & {
  permission: ConstructorParameters<typeof Gate>[0];
  tools: () => Promise<Listed[]>;
  finish: (call: Finished, conversation: string, signal: AbortSignal) => Promise<string>;
  interrupt: (session: string, call: string, signal: AbortSignal) => Promise<void>;
};

type Parked = { id: string; reply: (called: Called) => void };

const TURNS = Symbol.for("opencode.agy.turns");
const FOCUS_LINES = Symbol.for("opencode.agy.focus");
const followups = 2;
const stopped = "OpenCode stopped this turn before the call returned";
// Below agy's 3-minute MCP limit, so the bridge cancels before agy times the call out.
const deadline = 170_000;

type FocusTrack = { line: string; turn?: Turn };

// Kept on globalThis like the step registry, so a reloaded plugin copy still finds and cancels running turns.
export function turns(): Map<string, Turn> {
  const host = globalThis as typeof globalThis & { [TURNS]?: Map<string, Turn> };
  return (host[TURNS] ??= new Map());
}

function focusLines(): Map<string, FocusTrack> {
  const host = globalThis as typeof globalThis & { [FOCUS_LINES]?: Map<string, FocusTrack> };
  return (host[FOCUS_LINES] ??= new Map());
}

export async function reconcileFocus(sessionID: string, line: string) {
  const tracked = focusLines();
  const active = turns();
  const cur = active.get(sessionID);
  const prev = tracked.get(sessionID);
  if (!cur) {
    tracked.set(sessionID, { line });
    return;
  }
  if (prev && prev.line === line && (prev.turn === undefined || prev.turn === cur)) {
    tracked.set(sessionID, { line, turn: cur });
    return;
  }
  tracked.set(sessionID, { line });
  await cur.cancel().catch(() => undefined);
  if (active.get(sessionID) === cur) active.delete(sessionID);
}

export function clearFocus(sessionID: string) {
  focusLines().delete(sessionID);
}

export async function waiting(lane: string | undefined, plan: Plan) {
  const turn = lane ? turns().get(lane) : undefined;
  const returned = turn?.take(plan.results, plan.known?.session);
  if (turn && returned) return { turn, returned };
  await turn?.cancel();
  return undefined;
}

export class Turn {
  readonly transcript = new Transcript();
  readonly gate: Gate;
  session!: Session;
  meter!: Meter;
  private work: Promise<Result> | undefined;
  private boundary = Promise.withResolvers<void>();
  private parked: Parked | undefined;
  private timer: Timer | undefined;
  private readonly ended = new AbortController();
  private stopping: Promise<void> | undefined;
  private finishing = Promise.resolve();

  private constructor(
    private readonly opening: Opening,
    private readonly lane: string | undefined,
  ) {
    const { permission, owner, interrupt } = opening;
    this.gate = new Gate(permission, owner, this.transcript, undefined);
    this.gate.halted = async (id) => {
      if (owner.session) await interrupt(owner.session, id, this.ended.signal);
    };
  }

  static async open(opening: Opening, lane: string | undefined) {
    const turn = new Turn(opening, lane);
    turn.session = await Session.open(opening, {
      update: (update) => turn.update(update),
      permission: (call) => turn.judge(call),
      tools: { list: opening.tools, call: (name, input) => turn.call(name, input) },
      finish: (id) => turn.finish(id),
      restart: () => turn.transcript.end("Cancelled when OpenCode restarted a request Gemini never answered"),
    });
    turn.transcript.compacted = () => forget(turn.session.id);
    turn.meter = new Meter(turn.session.id);
    return turn;
  }

  private get done() {
    return this.ended.signal.aborted;
  }

  attach(
    emit: (part: LanguageModelV3StreamPart) => void,
    meta: Meta | undefined,
    message?: Promise<string | undefined>,
  ) {
    this.transcript.emit = emit;
    this.transcript.meta = meta;
    this.gate.restamp(message);
  }

  begin(prompt: Block[], seen: (users: number) => void) {
    if (this.lane) turns().set(this.lane, this);
    this.work = this.prompt(prompt).then((first) => {
      if (this.transcript.meta) seen(this.transcript.meta.users);
      return this.follow(first);
    });
  }

  take(results: readonly Returned[], session: string | undefined) {
    const parked = this.parked;
    if (!parked || this.done || session !== this.session.id) return undefined;
    const returned = results.find((result) => result.id === parked.id);
    if (returned) clearTimeout(this.timer);
    return returned;
  }

  resume(called: Called) {
    const parked = this.parked;
    if (!parked || this.done) return false;
    this.parked = undefined;
    this.boundary = Promise.withResolvers();
    parked.reply(called);
    return true;
  }

  async next(): Promise<Result | undefined> {
    if (!this.work) throw new Error("agy turn has no prompt");
    return Promise.race([this.work, this.boundary.promise.then(() => undefined)]);
  }

  park() {
    if (!this.lane || this.done) return false;
    this.transcript.emit = () => {};
    this.timer = setTimeout(() => void this.cancel(), deadline);
    return true;
  }

  close() {
    return this.stop(() => this.session.close());
  }

  cancel() {
    return this.stop(() => this.session.cancel(), true);
  }

  kill() {
    return this.stop(() => this.session.kill(), true);
  }

  private stop(exit: () => Promise<unknown>, abandon = false) {
    this.stopping ??= this.halt(exit, abandon);
    return this.stopping;
  }

  private async halt(exit: () => Promise<unknown>, abandon: boolean) {
    const exited = exit();
    this.ended.abort();
    if (abandon) forget(this.session.id);
    clearTimeout(this.timer);
    this.parked?.reply(failed(stopped));
    this.parked = undefined;
    await Promise.allSettled([abandon && this.gate.stop(), exited]);
    if (this.lane && turns().get(this.lane) === this) turns().delete(this.lane);
  }

  private prompt(blocks: Block[]) {
    const reply = this.session.prompt(blocks);
    const settled = () => {
      if (this.parked) void this.cancel();
    };
    void reply.then(settled, settled);
    return reply;
  }

  private async judge(call: Parameters<Gate["judge"]>[0]) {
    await this.finishing;
    return this.gate.judge(call);
  }

  private update(update: Update) {
    if (update.toolCallId && closed(update.status)) this.gate.release(update.toolCallId);
    this.transcript.update(update);
  }

  private finish(id: string) {
    const call = this.gate.release(id);
    if (!call) return Promise.resolve("");
    const note = this.opening.finish(call, this.session.id, this.gate.signal);
    const earlier = this.finishing;
    if (call.tool === "edit") this.finishing = note.then(() => earlier);
    return note;
  }

  private async call(name: string, input: Record<string, unknown>): Promise<Called> {
    const claimed = this.gate.claim(name, input);
    if ("problem" in claimed) return failed(claimed.problem);
    if (this.done) return failed(stopped);
    if (this.parked) return failed("OpenCode runs one tool call at a time; call it again after the last one returns");
    this.transcript.end();
    this.transcript.request(claimed.id, name, input);
    const { promise, resolve } = Promise.withResolvers<Called>();
    this.parked = { id: claimed.id, reply: resolve };
    this.boundary.resolve();
    return promise;
  }

  private async follow(first: Result): Promise<Result> {
    let result = first;
    for (let left = followups; ; left--) {
      const refused = this.gate.take();
      if (refused.length === 0 || this.gate.declined || this.gate.stopped || this.done) return result;
      if (left === 0) {
        this.transcript.say(
          `OpenCode ended this turn after ${followups} follow-ups because the agy agent kept making tool calls it refused. The last refusals:\n${refused.join("\n")}`,
        );
        return result;
      }
      const next = await this.prompt([
        {
          type: "text",
          text: `OpenCode refused these tool calls, so they did not run:\n${refused.join("\n")}\nContinue the task within these limits.`,
        },
      ]);
      result = { ...next, usage: add(result.usage, next.usage) };
    }
  }
}
