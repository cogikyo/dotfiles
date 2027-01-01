import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Agent } from "./acp.ts";
import { environment, finishEnv, ownerEnv, profile } from "./cli.ts";
import { Bridge, type Tools } from "./bridge.ts";
import type { Call } from "./calls.ts";
import { files, type Owner } from "./gate.ts";
import { preface } from "./prompt.ts";
import { failed } from "./tools.ts";

export type Update = {
  sessionUpdate: string;
  toolCallId?: string;
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  used?: unknown;
};

export function closed(status: string | undefined) {
  return status === "completed" || status === "failed";
}

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
};

export type Result = { stopReason: string; usage?: Usage };

export type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export function add(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedReadTokens: (a.cachedReadTokens ?? 0) + (b.cachedReadTokens ?? 0),
    cachedWriteTokens: (a.cachedWriteTokens ?? 0) + (b.cachedWriteTokens ?? 0),
    thoughtTokens: (a.thoughtTokens ?? 0) + (b.thoughtTokens ?? 0),
  };
}

export type Sink = {
  update: (update: Update) => void;
  permission: (call: Call & Update) => Promise<boolean>;
  tools: Tools;
  finish: (id: string) => Promise<string>;
  restart: () => void;
};

export type Start = {
  command: string;
  owner: Owner;
  system: string;
  resume?: string;
};

type Option = { id: string; category?: string; currentValue?: string; options?: { value: string }[] };

type Initialized = {
  agentCapabilities?: { _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } } };
};

type Opened = {
  sessionId: string;
  configOptions?: Option[];
  _meta?: { antigravity?: { tier?: { name?: string } } };
};

function instructions(initialized: Initialized, start: Start) {
  if (initialized?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true)
    throw failure(
      "invalid_request",
      "agy agent does not advertise systemPrompt.append, so it cannot receive OpenCode's instructions; update agy (antigravity-cli)",
    );
  const append = [preface(), start.system].filter(Boolean).join("\n\n");
  return { _meta: { antigravity: { systemPrompt: { append } } } };
}

export function failure(code: "invalid_request" | "insufficient_quota" | "unavailable", message: string) {
  return Object.assign(new Error(message), { code });
}

export const unconfirmed =
  "Google didn't return this account's plan, so its servers are probably failing. agy won't run without confirming the plan.";

const paid = /^Google AI (Plus|Pro|Ultra)\b/;
const settings = join(profile, "antigravity-cli", "settings.json");
const strict = `${JSON.stringify({ toolPermission: "strict" })}\n`;
const hooks = join(profile, "config", "hooks.json");
// One slow keyring answer makes agy write this file and ignore the saved login for an hour.
const skip = join(profile, "antigravity-cli", "cache", "antigravity-keyring-unavailable");
const limits = join(import.meta.dir, "..", "limit");
const grace = 5_000;
// Healthy turns almost never go silent this long; Google has accepted the request and won't answer it.
const stall = 90_000;
// agy sends nothing while Gemini writes a tool call, and a long file takes minutes.
const writing = 5 * 60_000;
const quiet = 35 * 60_000;
const opening = 30_000;
const unopened = `agy didn't open a conversation within ${opening / 1000} seconds, so Google's servers are probably failing`;
const restarts = 5;
const again: Block[] = [
  {
    type: "text",
    text: "Gemini stopped responding, so OpenCode restarted your last request. Continue where you left off.",
  },
];

export class Session {
  id = "";
  tier = "";
  resumed = false;
  private readonly agent: Agent;
  private config: Option[] = [];
  private reply: Promise<unknown> = Promise.resolve();
  private timer: Timer | undefined;
  private asks = 0;
  private readonly commands = new Set<string>();
  private stalled: ((error: Error) => void) | undefined;
  private dropped = false;
  private answering = false;
  private progressed = false;
  private ended = false;

  private constructor(
    private readonly start: Start,
    private readonly sink: Sink,
    private readonly bridge: Bridge,
  ) {
    const env = {
      ...environment(),
      ...(process.platform === "linux" && { PATH: `${limits}:${process.env.PATH}` }),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      PAGER: "cat",
      [ownerEnv]: JSON.stringify(start.owner),
      OPENCODE_SESSION_ID: start.owner.session ?? "",
      [finishEnv]: bridge.finish,
    };
    const command = [start.command, "acp", "--gemini-dir", profile];
    this.agent = new Agent(command, start.owner.directory, env, {
      notify: (method, params) => {
        if (method !== "session/update") return;
        this.track(params.update);
        const { sessionUpdate, status } = params.update;
        if (sessionUpdate.startsWith("agent_")) this.answering = true;
        else if (closed(status)) this.answering = false;
        this.progressed ||= !this.dropped && status === "completed";
        this.touch();
        sink.update(params.update);
      },
      request: (method, params) => {
        this.touch();
        if (method === "session/request_permission") return this.answer(params);
        throw new Error(`${method} is not supported by this client`);
      },
    });
    void this.agent.exited.then(() => bridge.close());
  }

  static async open(start: Start, sink: Sink) {
    const bun = Bun.which("bun");
    if (!bun) throw failure("invalid_request", "bun was not found on PATH; the agy tool hook needs it");
    const unsafe = customizations(start.owner.directory);
    if (unsafe)
      throw failure("invalid_request", `${unsafe} can run code outside OpenCode's permission checks; remove it first`);
    const hook = (matcher: string, file: string, timeout: number) => ({
      matcher,
      hooks: [
        {
          type: "command",
          command: `'${bun}' --config=/dev/null --no-env-file '${join(import.meta.dir, file)}'`,
          timeout,
        },
      ],
    });
    const opencode = {
      PreToolUse: [hook("*", "hook.ts", 10)],
      PostToolUse: [hook(Object.keys(files).join("|"), "posthook.ts", 30)],
    };
    await enforce(settings, strict);
    await enforce(hooks, `${JSON.stringify({ opencode })}\n`);
    await rm(skip, { force: true });
    let session: Session | undefined;
    const hold = <T>(work: () => Promise<T>) => (session ? session.hold(work) : work());
    const bridge = await Bridge.open(
      bun,
      {
        list: () => sink.tools.list(),
        call: async (name, input) =>
          session?.dropped
            ? failed("OpenCode cancelled this request before the call arrived")
            : hold(() => sink.tools.call(name, input)),
      },
      sink.finish,
    );
    try {
      session = new Session(start, sink, bridge);
    } catch (error) {
      await bridge.close();
      throw error;
    }
    const { promise: expired, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => reject(failure("unavailable", unopened)), opening);
    try {
      await Promise.race([session.handshake(), expired]);
    } catch (error) {
      session.agent.kill();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return session;
  }

  async configure(model: string, effort: string | undefined) {
    await this.choose("model", model);
    if (effort !== undefined) await this.choose("thought_level", effort);
  }

  async prompt(prompt: Block[]): Promise<Result> {
    let usage: Usage | undefined;
    let left = restarts;
    for (let blocks = prompt; ; blocks = again) {
      this.answering = false;
      this.progressed = false;
      const result = await this.send(blocks);
      usage = add(usage, result.usage);
      if (!this.dropped || this.ended || result.stopReason !== "cancelled") return { ...result, usage };
      if (this.progressed) left = restarts;
      if (left-- === 0)
        throw new Error(`Gemini stopped responding ${restarts + 1} times without finishing a tool call`);
      this.commands.clear();
      this.sink.restart();
    }
  }

  async cancel() {
    this.ended = true;
    if (this.id) this.agent.notify("session/cancel", { sessionId: this.id });
    await Promise.race([this.reply, Bun.sleep(grace)]);
    await this.kill();
  }

  close() {
    return this.agent.close(grace);
  }

  async kill() {
    this.ended = true;
    this.agent.kill();
    await this.agent.exited;
  }

  private async send(prompt: Block[]): Promise<Result> {
    this.dropped = false;
    const reply = this.agent.request("session/prompt", { sessionId: this.id, prompt });
    this.reply = reply.catch(() => undefined);
    const watchdog = new Promise<never>((_, reject) => {
      this.stalled = reject;
    });
    this.touch();
    try {
      return await Promise.race([reply, watchdog]);
    } finally {
      clearTimeout(this.timer);
      this.stalled = undefined;
    }
  }

  private async handshake() {
    const initialized: Initialized = await this.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "opencode", version: "0" },
    });
    const base = { cwd: this.start.owner.directory, mcpServers: [this.bridge.spec] };
    const meta = instructions(initialized, this.start);
    let opened: Opened | undefined;
    if (this.start.resume) {
      opened = await this.agent
        .request("session/resume", { ...base, sessionId: this.start.resume, ...meta })
        .catch(() => undefined);
      this.resumed = opened !== undefined;
    }
    if (!opened) {
      // agy persists session/new appends across turns; session/resume scopes them to one process so prompt updates apply.
      const created: Opened = await this.agent.request("session/new", base);
      const prompted: Opened = await this.agent.request("session/resume", {
        ...base,
        sessionId: created.sessionId,
        ...meta,
      });
      opened = prompted;
    }
    this.tier = opened._meta?.antigravity?.tier?.name ?? "";
    if (!this.tier) throw failure("unavailable", unconfirmed);
    if (!paid.test(this.tier))
      throw failure(
        "invalid_request",
        `agy agent reports plan "${this.tier}", not a paid Google AI plan; refusing to run on it`,
      );
    this.id = opened.sessionId;
    this.config = opened.configOptions ?? [];
  }

  private async choose(category: string, value: string) {
    const option = this.config.find((item) => item.category === category);
    if (!option) throw failure("invalid_request", `agy agent offers no ${category} option`);
    if (option.currentValue === value) return;
    const values = (option.options ?? []).map((item) => item.value);
    if (!values.includes(value))
      throw failure(
        "invalid_request",
        `This Google account does not offer ${category} "${value}"; it offers ${values.join(", ")}`,
      );
    const result = await this.agent.request("session/set_config_option", {
      sessionId: this.id,
      configId: option.id,
      value,
    });
    this.config = result?.configOptions ?? this.config;
  }

  private async answer(params: { toolCall: Call & Update; options?: { optionId: string; kind: string }[] }) {
    if (this.dropped) return { outcome: { outcome: "cancelled" } };
    const allowed = await this.hold(() => this.sink.permission(params.toolCall));
    const wanted = allowed ? "allow_once" : "reject_once";
    const option = params.options?.find((item) => item.kind === wanted);
    return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
  }

  private async hold<T>(work: () => Promise<T>) {
    this.asks++;
    clearTimeout(this.timer);
    try {
      return await work();
    } finally {
      this.asks--;
      this.touch();
    }
  }

  private touch() {
    if (!this.stalled || this.dropped) return;
    clearTimeout(this.timer);
    if (this.asks > 0) return;
    const stalled = this.stalled;
    const limit = this.answering ? writing : stall;
    this.timer =
      this.commands.size > 0
        ? setTimeout(() => stalled(silent(quiet)), quiet)
        : setTimeout(() => this.drop(stalled, limit), limit);
  }

  // Cancelling frees a hung request at once and keeps the conversation; agy itself would wait 5 minutes to retry it.
  private drop(stalled: (error: Error) => void, limit: number) {
    this.dropped = true;
    this.agent.notify("session/cancel", { sessionId: this.id });
    this.timer = setTimeout(() => {
      stalled(silent(limit));
      this.agent.kill();
    }, grace);
  }

  private track({ name, status, toolCallId }: Update) {
    if (!toolCallId) return;
    if (closed(status)) this.commands.delete(toolCallId);
    else if (name === "run_command") this.commands.add(toolCallId);
  }
}

function silent(ms: number) {
  return new Error(`agy agent sent no update for ${ms / 60_000} minutes`);
}

function customizations(directory: string) {
  for (let dir = directory; ; dir = dirname(dir)) {
    const found = [".agents", ".agent", "_agents", "_agent"]
      .flatMap((root) =>
        ["hooks.json", "mcp_config.json", "plugins.json", "plugins"].map((name) => join(dir, root, name)),
      )
      .find((file) => existsSync(file));
    if (found) return found;
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return undefined;
  }
}

async function enforce(file: string, content: string) {
  const current = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (current === content) return;
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}`;
  try {
    await writeFile(temp, content);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
