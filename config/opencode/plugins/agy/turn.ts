import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Called, Listed } from "./bridge.ts";
import { Gate, type Owner } from "./gate.ts";
import type { Meta, Plan, Returned } from "./history.ts";
import { add, Session, type Block, type Result, type Start } from "./session.ts";
import { failed } from "./tools.ts";
import { Transcript } from "./transcript.ts";

export type Opening = Start & {
  permission: ConstructorParameters<typeof Gate>[0];
  tools: () => Promise<Listed[]>;
};

type Parked = { id: string; reply: (called: Called) => void };

const TURNS = Symbol.for("opencode.agy.turns");
const DRIVE_LINES = Symbol.for("opencode.agy.drive");
const followups = 2;
const stopped = "OpenCode stopped this turn before the call returned";
// Below agy's 3-minute MCP limit, so the bridge cancels before agy times the call out.
const deadline = 170_000;

type DriveTrack = { line: string; turn?: Turn };

// Kept on globalThis like the step registry, so a reloaded plugin copy still finds and cancels parked turns.
export function turns(): Map<string, Turn> {
  const host = globalThis as typeof globalThis & { [TURNS]?: Map<string, Turn> };
  return (host[TURNS] ??= new Map());
}

function driveLines(): Map<string, DriveTrack> {
  const host = globalThis as typeof globalThis & { [DRIVE_LINES]?: Map<string, DriveTrack> };
  return (host[DRIVE_LINES] ??= new Map());
}

export async function reconcileDrive(sessionID: string, line: string) {
  const tracked = driveLines();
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

export function clearDrive(sessionID: string) {
  driveLines().delete(sessionID);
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
  private work: Promise<Result> | undefined;
  private boundary = Promise.withResolvers<void>();
  private parked: Parked | undefined;
  private timer: Timer | undefined;
  private done = false;
  private stopping: Promise<void> | undefined;

  private constructor(
    owner: Owner,
    permission: Opening["permission"],
    private readonly lane: string | undefined,
  ) {
    this.gate = new Gate(permission, owner, this.transcript, undefined);
  }

  static async open(opening: Opening, lane: string | undefined) {
    const turn = new Turn(opening.owner, opening.permission, lane);
    turn.session = await Session.open(opening, {
      update: (update) => turn.transcript.update(update),
      permission: (call) => turn.gate.judge(call),
      tools: { list: opening.tools, call: (name, input) => turn.call(name, input) },
    });
    return turn;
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
    turns().set(this.lane, this);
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
    this.done = true;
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
