import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { Effect } from "effect";
import { located } from "../guard/paths.ts";
import type { Landing } from "../guard/policy.ts";
import { tracked } from "../guard/release.ts";
import { environment } from "./cli.ts";
import { bridged, wrapped, type Call, type Need } from "./calls.ts";
import type { Finished } from "./finish.ts";
import type { CheckRequest, NativeCheck } from "./hook.ts";
import { landing } from "./prompt.ts";
import type { Update } from "./session.ts";
import type { Transcript } from "./transcript.ts";

export type Owner = { session: string | undefined; agent: string | undefined; directory: string };

type Permission = Plugin.Context["permission"];

export const holds = new Map<string, string>();

type Source = { type: "tool"; messageID: string; id: string };

const hook = path.join(import.meta.dir, "hook.ts");
const checkDeadline = 8_000;
const stepDeadline = 30_000;
const reapDeadline = 5_000;
const reapInterval = 50;
const declined = "The user declined this tool call";
const unstamped =
  "OpenCode has no assistant message for this request to run tools under, as in compaction and generate requests";
const late = `OpenCode did not report this turn's assistant message within ${stepDeadline / 1000}s, so this call did not run`;
export const files: Record<string, Finished["tool"]> = { read_file: "read", write_file: "edit", edit_file: "edit" };
const halts = new Set<unknown>(["Permission.DeclinedError", "QuestionTool.CancelledError"]);

const unapplied = {
  missing: "OpenCode's tool hook left no record of rewriting this call for guard, so it did not run",
  differs: "OpenCode's tool hook rewrote this call differently than guard requires now, so it did not run",
};

export class Gate {
  halted: (id: string) => Promise<void> = () => Promise.resolve();
  declined = false;
  stopped = false;
  private refused: string[] = [];
  private readonly pending = new Set<string>();
  private readonly approved: { id: string; tool: string; input: Record<string, unknown> }[] = [];
  private readonly granted = new Map<string, Finished>();
  private readonly asking = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private id: string | undefined;

  constructor(
    private readonly permission: Permission,
    private readonly owner: Owner,
    private readonly transcript: Transcript,
    private message: Promise<string | undefined> | undefined,
  ) {}

  restamp(message: Promise<string | undefined> | undefined) {
    this.message = message;
    this.id = undefined;
  }

  async judge(call: Call & Update): Promise<boolean> {
    if (this.approve(call)) return true;
    this.transcript.call(call);
    if (this.declined || this.stopped) return this.decline(call);
    const session = this.owner.session;
    if (!session) return this.refuse(call, "this request has no OpenCode session to judge tool calls against");
    if (!this.message) return this.refuse(call, unstamped);
    const lane = { ...this.owner, session };
    const [checked, message] = await Promise.all([
      checkNative({ toolCallId: call.toolCallId, name: call.name, rawInput: call.rawInput }, lane, this.abort.signal),
      this.stamp(),
    ]);
    if (this.declined || this.stopped) return this.decline(call);
    if ("refuse" in checked) return this.refuse(call, checked.refuse);
    if (!message) return this.refuse(call, late);
    const source = { type: "tool" as const, messageID: message, id: call.toolCallId };
    const key = `${session} ${source.messageID} ${source.id}`;
    if (checked.push) holds.set(key, checked.push);
    try {
      await this.grant(session, source, checked.needs);
    } catch (error) {
      if (declines(error)) {
        if (this.declined) return this.decline(call);
        this.halt();
        const ended = this.halted(call.toolCallId);
        this.decline(call);
        await ended;
        return false;
      }
      return this.refuse(call, explain(error));
    } finally {
      holds.delete(key);
    }
    const tool = files[call.name ?? ""];
    const file = String(checked.input.path);
    const real = tool && resolved(file);
    if (real && lane.agent)
      this.granted.set(call.toolCallId, {
        tool,
        path: file,
        real,
        lane: { ...lane, agent: lane.agent },
        granted: checked.needs,
        source,
      });
    return true;
  }

  release(id: string) {
    const call = this.granted.get(id);
    this.granted.delete(id);
    return call;
  }

  get signal() {
    return this.abort.signal;
  }

  private approve(call: Call & Update) {
    const tool = bridged(call.name);
    if (!tool || !this.owner.session || !this.message || this.declined || this.stopped) return false;
    const { toolSummary: _, ...input } = record(call.rawInput) ? call.rawInput : {};
    this.approved.push({ id: call.toolCallId, tool, input });
    return true;
  }

  claim(tool: string, input: Record<string, unknown>): { id: string } | { problem: string } {
    const call = this.approved.find(
      (approved) => approved.tool === tool && Bun.deepEquals(approved.input, input, true),
    );
    if (!call)
      return {
        problem: this.approved.some((approved) => approved.tool === tool)
          ? `the arguments did not match the approved \`${tool}\` call, so OpenCode did not run it`
          : `OpenCode approved no pending \`${tool}\` call`,
      };
    this.approved.splice(this.approved.indexOf(call), 1);
    return { id: call.id };
  }

  take() {
    const refused = this.refused;
    this.refused = [];
    return refused;
  }

  async stop() {
    this.stopped = true;
    this.granted.clear();
    this.abort.abort();
    const session = this.owner.session;
    if (!session) return;
    for (const deadline = Date.now() + reapDeadline; this.pending.size > 0 && Date.now() < deadline;) {
      const requests = await this.permission.list({ sessionID: session }).catch(() => []);
      await Promise.allSettled(
        requests
          .filter((request) => request.source && this.pending.has(request.source.id))
          .map((request) => this.permission.reply({ sessionID: session, requestID: request.id, decision: "reject" })),
      );
      if (this.asking.size === 0) return;
      await Bun.sleep(reapInterval);
    }
  }

  private async stamp(): Promise<string | undefined> {
    const message = this.message;
    const signal = this.abort.signal;
    if (this.id || !message || signal.aborted) return this.id;
    this.id = await new Promise<string | undefined>((resolve) => {
      const settle = (id: string | undefined) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        resolve(id);
      };
      const stop = () => settle(undefined);
      const timer = setTimeout(stop, stepDeadline);
      signal.addEventListener("abort", stop, { once: true });
      void message.then(settle);
    });
    return this.id;
  }

  private async grant(session: string, source: Source, list: Need[]) {
    this.pending.add(source.id);
    try {
      await list.reduce(
        (chain, need) =>
          chain.then(() =>
            this.ask({
              sessionID: session,
              agent: this.owner.agent,
              action: need.action,
              resources: need.resources,
              save: need.save,
              source,
            }),
          ),
        Promise.resolve(),
      );
    } finally {
      this.pending.delete(source.id);
    }
  }

  private refuse(call: Call & Update, reason: string) {
    this.transcript.settle(call.toolCallId, reason, true);
    this.refused.push(`- ${call.title ?? call.name ?? "a tool call"}: ${reason}`);
    return false;
  }

  private ask(request: Parameters<Permission["assert"]>[0]) {
    const asked = this.permission.assert(request);
    this.asking.add(asked);
    const drop = () => void this.asking.delete(asked);
    asked.then(drop, drop);
    return asked;
  }

  private halt() {
    this.declined = true;
    this.granted.clear();
    this.abort.abort();
  }

  private decline(call: Call & Update) {
    this.transcript.settle(call.toolCallId, declined, true);
    return false;
  }
}

function resolved(file: string) {
  try {
    return located(file);
  } catch {
    return undefined;
  }
}

function declines(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return halts.has(Reflect.get(error, "_tag")) || declines(Reflect.get(error, "error"));
}

function explain(error: unknown) {
  return error instanceof Error && error.message ? error.message : String(error);
}

// Spawned from disk because the host caches this module per provider variant, and guard edits must reach running lanes.
async function spawnCheck(request: CheckRequest, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return { refuse: declined };
  const bun = Bun.which("bun");
  if (!bun) return { refuse: "bun was not found on PATH; the agy tool guard needs it" };
  const timeout = AbortSignal.timeout(checkDeadline);
  try {
    const proc = Bun.spawn([bun, "--config=/dev/null", "--no-env-file", hook, "--check"], {
      cwd: import.meta.dir,
      env: { ...environment(), GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", PAGER: "cat" },
      stdin: new Blob([JSON.stringify(request)]),
      stdout: "pipe",
      stderr: "pipe",
      killSignal: "SIGKILL",
      signal: AbortSignal.any([signal, timeout]),
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (signal.aborted) return { refuse: declined };
    if (timeout.aborted) {
      return { refuse: `the guard check timed out after ${checkDeadline / 1000}s, so this call did not run` };
    }
    if (proc.exitCode !== 0 || proc.signalCode) {
      const detail =
        stderr.trim().slice(-400) || (proc.signalCode ? `killed by ${proc.signalCode}` : `exit ${proc.exitCode}`);
      return { refuse: `the guard check failed (${detail}), so this call did not run` };
    }
    return JSON.parse(stdout);
  } catch (error) {
    return { refuse: `the guard check failed (${explain(error)}), so this call did not run` };
  }
}

async function checkNative(call: Call, owner: Owner & { session: string }, signal: AbortSignal): Promise<NativeCheck> {
  const checked = decode(await spawnCheck({ call, owner }, signal));
  if ("refuse" in checked) return checked;
  const marker = await wrapped(call.toolCallId, checked.overwrite);
  if (marker !== "applied") return { refuse: unapplied[marker] };
  if (checked.merges.length && (await Effect.runPromise(tracked(owner.session, checked.merges))))
    return { refuse: landing };
  return checked;
}

function decode(reply: unknown): NativeCheck {
  if (!record(reply)) return { refuse: "the guard check returned an invalid reply, so this call did not run" };
  if (typeof reply.refuse === "string" && reply.refuse) return { refuse: reply.refuse };
  if (
    !record(reply.input) ||
    !Array.isArray(reply.merges) ||
    !reply.merges.every(isLanding) ||
    !Array.isArray(reply.needs) ||
    !reply.needs.every(isNeed) ||
    (reply.push !== undefined && typeof reply.push !== "string") ||
    (reply.overwrite !== undefined && !record(reply.overwrite))
  ) {
    return { refuse: "the guard check returned an invalid reply, so this call did not run" };
  }
  return { input: reply.input, merges: reply.merges, needs: reply.needs, push: reply.push, overwrite: reply.overwrite };
}

function isLanding(value: unknown): value is Landing {
  return (
    record(value) &&
    value.publish === false &&
    typeof value.tip === "string" &&
    (value.dir === undefined || typeof value.dir === "string")
  );
}

function isNeed(value: unknown): value is Need {
  return record(value) && typeof value.action === "string" && stringList(value.resources) && stringList(value.save);
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
