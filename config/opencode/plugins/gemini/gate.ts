import { randomUUID } from "node:crypto";
import path from "node:path";
import { Agent, type Plugin } from "@opencode/plugin";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { CallID } from "@opencode/schema/tool";
import type { Called } from "./bridge.ts";
import { temp } from "../guard/paths.ts";
import { environment } from "./agy.ts";
import { bridged, plan, wrapped, type Call, type Need } from "./calls.ts";
import { executor, parameters } from "./codemode.ts";
import type { BridgedCheck, CheckRequest, NativeCheck } from "./hook.ts";
import type { Update } from "./session.ts";
import { before, called, decode, failed, listed, type Catalog, type Result, type Tool } from "./tools.ts";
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
const halts = new Set<unknown>(["Permission.DeclinedError", "QuestionTool.CancelledError"]);

const unapplied = {
  missing: "OpenCode's tool hook left no record of rewriting this call for guard, so it did not run",
  differs: "OpenCode's tool hook rewrote this call differently than guard requires now, so it did not run",
};

export class Gate {
  declined = false;
  stopped = false;
  private refused: string[] = [];
  private readonly pending = new Set<string>();
  private readonly approved: { id: string; tool: string; input: Record<string, unknown> }[] = [];
  private readonly asking = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private tools: Promise<Catalog> | undefined;
  private id: string | undefined;

  constructor(
    private readonly permission: Permission,
    private readonly owner: Owner,
    private readonly transcript: Transcript,
    private readonly catalog: () => Promise<Catalog>,
    private readonly message: Promise<string | undefined> | undefined,
  ) {}

  async judge(call: Call & Update): Promise<boolean> {
    this.transcript.call(call);
    if (this.declined || this.stopped) return this.decline(call);
    const session = this.owner.session;
    if (!session) return this.refuse(call, "this request has no OpenCode session to judge tool calls against");
    if (!this.message) return this.refuse(call, unstamped);
    const lane = { ...this.owner, session };
    const tool = bridged(call.name);
    if (tool) {
      const steps = plan(call, lane);
      if ("refuse" in steps) return this.refuse(call, steps.refuse);
      const input = Object.fromEntries(Object.entries(steps.input).filter(([key]) => key !== "toolSummary"));
      this.approved.push({ id: call.toolCallId, tool, input });
      return true;
    }
    const [checked, message] = await Promise.all([
      checkNative({ toolCallId: call.toolCallId, name: call.name, rawInput: call.rawInput }, lane, this.abort.signal),
      this.stamp(),
    ]);
    if (this.declined || this.stopped) return this.decline(call);
    if ("refuse" in checked) return this.refuse(call, checked.refuse);
    const marker = await wrapped(call.toolCallId, checked.overwrite);
    if (marker !== "applied") return this.refuse(call, unapplied[marker]);
    if (!message) return this.refuse(call, late);
    const source = { type: "tool" as const, messageID: message, id: call.toolCallId };
    const key = `${session} ${source.messageID} ${source.id}`;
    if (checked.push) holds.set(key, checked.push);
    try {
      await this.grant(session, source, checked.needs);
    } catch (error) {
      if (declines(error)) {
        this.halt();
        return this.decline(call);
      }
      return this.refuse(call, explain(error));
    } finally {
      holds.delete(key);
    }
    return true;
  }

  async list(described: ReadonlyMap<string, string>) {
    const { direct, scripted } = await this.available();
    const tools = [...direct.values()].flatMap((tool) => listed(tool, described.get(tool.id)) ?? []);
    if (!scripted) return tools;
    return [...tools, { name: "execute", description: described.get("execute") ?? "", inputSchema: parameters }];
  }

  async call(name: string, input: Record<string, unknown>): Promise<Called> {
    const call = this.claim(name, input);
    if (!call)
      return failed(
        this.approved.some((approved) => approved.tool === name)
          ? `the arguments did not match the approved \`${name}\` call, so OpenCode did not run it`
          : `OpenCode approved no pending \`${name}\` call`,
      );
    const { direct, scripted } = await this.available();
    const tool =
      name === "execute" && scripted
        ? executor(scripted, {
            call: (id, inner, given, signal) =>
              this.run(id, inner.id, inner, given, AbortSignal.any([this.abort.signal, signal])),
            assert: (request, signal) => this.assert(request, signal),
          })
        : direct.get(name);
    const ran = await this.run(call.id, name, tool, input);
    if ("problem" in ran) return this.fail(call.id, ran.problem);
    const file = `${/^[\w-]+$/.test(call.id) ? call.id : randomUUID()}.txt`;
    const result = await called(ran.result, path.join(temp, "output", ran.session, file));
    const error = name === "execute" && ran.result.metadata?.error === true;
    const shown = result.content.map((item) => (item.type === "text" ? item.text : `[${item.mimeType} image]`));
    this.transcript.settle(call.id, shown.join("\n"), error, ran.result.metadata);
    return error ? { ...result, isError: true } : result;
  }

  private async run(
    id: string,
    name: string,
    tool: Pick<Tool, "id" | "input" | "execute"> | undefined,
    input: Record<string, unknown>,
    signal = this.abort.signal,
  ): Promise<{ result: Result; session: string } | { problem: string }> {
    if (this.declined || this.stopped || signal.aborted) return { problem: declined };
    const { session, agent } = this.owner;
    if (!tool || !session || !agent) return { problem: `\`${name}\` is not available to this agent` };
    const [checked, message] = await Promise.all([
      checkBridged(name, input, { ...this.owner, session }, signal),
      this.stamp(),
    ]);
    if (this.declined || this.stopped || signal.aborted) return { problem: declined };
    if ("refuse" in checked) return { problem: checked.refuse };
    if (!message) return { problem: late };
    const decoded = await decode(tool, before(name, id, checked.input));
    if ("problem" in decoded) return decoded;
    if (this.declined || this.stopped || signal.aborted) return { problem: declined };
    this.pending.add(id);
    try {
      const context = {
        sessionID: Session.ID.make(session),
        agent: Agent.ID.make(agent),
        messageID: SessionMessage.ID.make(message),
        id: CallID.make(id),
        signal,
        progress: async () => {},
      };
      return { result: await tool.execute(decoded.value, context), session };
    } catch (error) {
      if (!declines(error)) return { problem: this.declined ? declined : explain(error) };
      this.halt();
      return { problem: declined };
    } finally {
      this.pending.delete(id);
    }
  }

  private async assert(request: Parameters<Permission["assert"]>[0], signal: AbortSignal) {
    if (this.declined || this.stopped) throw new Error(declined);
    try {
      await this.ask(request);
    } catch (error) {
      if (!declines(error)) throw new Error(explain(error), { cause: error });
      if (!signal.aborted) this.halt();
      throw new Error(declined, { cause: error });
    }
  }

  take() {
    const refused = this.refused;
    this.refused = [];
    return refused;
  }

  async stop() {
    this.stopped = true;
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
    this.abort.abort();
  }

  private decline(call: Call & Update) {
    this.transcript.settle(call.toolCallId, declined, true);
    return false;
  }

  private fail(id: string, reason: string) {
    this.transcript.settle(id, reason, true);
    return failed(reason);
  }

  private available() {
    this.tools ??= this.catalog();
    return this.tools;
  }

  private claim(tool: string, input: Record<string, unknown>) {
    const call = this.approved.find(
      (approved) => approved.tool === tool && Bun.deepEquals(approved.input, input, true),
    );
    if (call) this.approved.splice(this.approved.indexOf(call), 1);
    return call;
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
  if (!bun) return { refuse: "bun was not found on PATH; the Gemini tool guard needs it" };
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
  const reply = await spawnCheck({ kind: "native", call, owner }, signal);
  if (!record(reply)) return { refuse: "the guard check returned an invalid reply, so this call did not run" };
  if (typeof reply.refuse === "string" && reply.refuse) return { refuse: reply.refuse };
  if (
    !record(reply.input) ||
    !Array.isArray(reply.needs) ||
    !reply.needs.every(isNeed) ||
    (reply.push !== undefined && typeof reply.push !== "string") ||
    (reply.overwrite !== undefined && !record(reply.overwrite))
  ) {
    return { refuse: "the guard check returned an invalid reply, so this call did not run" };
  }
  return { input: reply.input, needs: reply.needs, push: reply.push, overwrite: reply.overwrite };
}

async function checkBridged(
  tool: string,
  input: Record<string, unknown>,
  owner: Owner & { session: string },
  signal: AbortSignal,
): Promise<BridgedCheck> {
  const reply = await spawnCheck({ kind: "bridged", tool, input, owner }, signal);
  if (!record(reply)) return { refuse: "the guard check returned an invalid reply, so this call did not run" };
  if (typeof reply.refuse === "string" && reply.refuse) return { refuse: reply.refuse };
  if (!record(reply.input)) return { refuse: "the guard check returned an invalid reply, so this call did not run" };
  return { input: reply.input };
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
