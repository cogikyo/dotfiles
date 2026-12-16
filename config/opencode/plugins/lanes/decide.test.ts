import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Goal } from "@opencode/schema/goal";
import { DateTime, Effect, Exit, Logger, Schema, Scope, Stream } from "effect";
import { writeProviderCache } from "../usage/cache.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { start } from "../workflow/state.ts";
import {
  DECIDER,
  formatDecideContext,
  formatGoal,
  formatRepo,
  formatWorkflow,
  parseRevParse,
  readRepo,
  turnStarters,
  type ContextMessage,
  type GitExec,
} from "./decide.ts";
import plugin from "./server.ts";

type Progress = { progress: (input: { sessionID: string }) => Effect.Effect<void> };
type Execute = (
  input: unknown,
  context: Progress,
) => Effect.Effect<{ readonly content: unknown; readonly metadata?: unknown }, unknown>;

const scratchRoot = "/tmp/opencode/lanes-decide-test";
mkdirSync(scratchRoot, { recursive: true });
const tempDir = mkdtempSync(path.join(scratchRoot, "run-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

const SAMPLE_WORKFLOW = [
  "Wave 2: lanes and byline",
  "1 build/general local/test-model: implement decide injection",
  "  - auto-inject context",
  "2 verify/decide local/test-model: review wave",
  "  after: 1",
].join("\n");

function runGit(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

describe("formatGoal", () => {
  test("renders active goal with verbatim multiline objective, rounds, and reason", () => {
    const objective = "Ship Wave 2:\n- inject context\n- fix snap-back";
    expect(
      formatGoal({
        ok: true,
        value: { status: "active", objective, rounds: 2, maxRounds: 8, reason: "recheck after fix" },
      }),
    ).toEqual(["Goal: active (rounds 2/8, reason: recheck after fix)", "Goal objective:", objective]);
  });

  test("renders active goal without reason, no goal, and RPC failure", () => {
    expect(
      formatGoal({ ok: true, value: { status: "paused", objective: "Hold here", rounds: 0, maxRounds: 5 } }),
    ).toEqual(["Goal: paused (rounds 0/5)", "Goal objective:", "Hold here"]);
    expect(formatGoal({ ok: true, value: null })).toEqual(["Goal: none"]);
    expect(formatGoal({ ok: false, reason: "rpc offline" })).toEqual(["Goal: unavailable: rpc offline"]);
  });
});

describe("formatWorkflow", () => {
  test("renders active workflow status and handles none or failure", () => {
    const flow = { ...start(undefined, SAMPLE_WORKFLOW), links: { ses_child: 1 } };
    const lines = formatWorkflow({
      ok: true,
      value: { flow, lanes: { ses_child: { lane: "running", name: "lanes" } } },
    });
    expect(lines[0]).toBe("Workflow:");
    expect(lines[1]).toContain("Workflow rev 1: Wave 2: lanes and byline");
    expect(lines[1]).toContain("[running: lanes]");
    expect(lines[1]).toContain("Ready: none");

    expect(formatWorkflow({ ok: true, value: {} })).toEqual(["Workflow: none"]);
    expect(formatWorkflow({ ok: false, reason: "workflow state lookup failed" })).toEqual([
      "Workflow: unavailable: workflow state lookup failed",
    ]);
  });
});

describe("repo detection", () => {
  test("parses main repo, linked worktree, detached HEAD, non-git, and git errors", async () => {
    expect(parseRevParse("/repo/sub", "/repo\n/repo/.git\n/repo/.git\n")).toEqual({
      directory: "/repo/sub",
      toplevel: "/repo",
      linked: false,
      mainRepo: undefined,
    });

    const linkedExec: GitExec = async (args) => {
      if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
        return { stdout: "/repo/.worktrees/wt\n/repo/.git/worktrees/wt\n/repo/.git\n" };
      if (args[0] === "branch") return { stdout: "feature/x\n" };
      throw new Error("unexpected");
    };
    const linked = await readRepo("/repo/.worktrees/wt", linkedExec);
    expect(formatRepo(linked)).toEqual([
      "Repo:",
      "  directory: /repo/.worktrees/wt",
      "  toplevel: /repo/.worktrees/wt",
      "  worktree: linked (main repo: /repo)",
      "  branch: feature/x",
    ]);

    const detachedExec: GitExec = async (args) => {
      if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
        return { stdout: "/repo\n/repo/.git\n/repo/.git\n" };
      if (args[0] === "branch") return { stdout: "\n" };
      if (args[0] === "rev-parse" && args.includes("--short")) return { stdout: "1be98e8f\n" };
      throw new Error("unexpected");
    };
    const detached = await readRepo("/repo", detachedExec);
    expect(formatRepo(detached)).toEqual([
      "Repo:",
      "  directory: /repo",
      "  toplevel: /repo",
      "  worktree: no",
      "  branch: detached (1be98e8f)",
    ]);

    const plainExec: GitExec = async () => {
      throw Object.assign(new Error("exit 128"), {
        stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
      });
    };
    expect(formatRepo(await readRepo("/tmp/plain", plainExec))).toEqual(["Repo: /tmp/plain (not a git repo)"]);

    const timeoutExec: GitExec = async () => {
      throw Object.assign(new Error("killed"), { killed: true });
    };
    expect(formatRepo(await readRepo("/tmp/slow", timeoutExec))).toEqual(["Repo: unavailable: timed out after 2s"]);
  });

  test("reports branch unavailable instead of detached when git branch --show-current fails", async () => {
    let headLookups = 0;
    const branchFailExec: GitExec = async (args) => {
      if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
        return { stdout: "/repo\n/repo/.git\n/repo/.git\n" };
      if (args[0] === "branch") throw Object.assign(new Error("killed"), { killed: true });
      if (args[0] === "rev-parse" && args.includes("--short")) {
        headLookups++;
        return { stdout: "deadbeef\n" };
      }
      throw new Error("unexpected");
    };
    const result = await readRepo("/repo", branchFailExec);
    expect(headLookups).toBe(0);
    expect(formatRepo(result)).toEqual([
      "Repo:",
      "  directory: /repo",
      "  toplevel: /repo",
      "  worktree: no",
      "  branch: unavailable (timed out after 2s)",
    ]);
  });

  test("resolves real git repo, linked worktree, detached HEAD, and non-git dir", async () => {
    const main = path.join(tempDir, "main-repo");
    const sub = path.join(main, "nested");
    const wt = path.join(tempDir, "linked-wt");
    const plain = path.join(tempDir, "not-a-repo");
    mkdirSync(sub, { recursive: true });
    mkdirSync(plain, { recursive: true });

    runGit(main, "init", "-b", "main");
    writeFileSync(path.join(main, "README.md"), "hello\n");
    runGit(main, "add", "README.md");
    runGit(main, "commit", "-m", "init");
    const sha = runGit(main, "rev-parse", "--short", "HEAD");

    const mainRes = await readRepo(sub);
    expect(mainRes).toEqual({
      ok: true,
      value: {
        kind: "git",
        directory: sub,
        toplevel: realpathSync(main),
        linked: false,
        mainRepo: undefined,
        branch: "main",
      },
    });

    runGit(main, "worktree", "add", "-b", "wt-branch", wt);
    const wtRes = await readRepo(wt);
    expect(wtRes).toEqual({
      ok: true,
      value: {
        kind: "git",
        directory: wt,
        toplevel: realpathSync(wt),
        linked: true,
        mainRepo: realpathSync(main),
        branch: "wt-branch",
      },
    });

    runGit(wt, "checkout", "--detach", "HEAD");
    const detachedRes = await readRepo(wt);
    expect(detachedRes).toEqual({
      ok: true,
      value: {
        kind: "git",
        directory: wt,
        toplevel: realpathSync(wt),
        linked: true,
        mainRepo: realpathSync(main),
        head: sha,
      },
    });

    const plainRes = await readRepo(plain);
    expect(plainRes).toEqual({ ok: true, value: { kind: "plain", directory: plain } });
  });
});

describe("turnStarters", () => {
  test("slices after latest idle or completed compaction and keeps steered user and synthetic messages", () => {
    const messages: ContextMessage[] = [
      { type: "user", text: "old turn before compaction" },
      { type: "compaction", status: "completed" },
      { type: "synthetic", text: "post compaction wake" },
      { type: "idle" },
      { type: "synthetic", metadata: { source: "goal" }, text: "Continue toward objective: ship Wave 2." },
      { type: "assistant" },
      {
        type: "synthetic",
        description: "Mail from PM: status check",
        metadata: { source: "mail", kind: "ask", urgent: true, sender: "PM", subject: "status check" },
        text: "<mail>body</mail>",
      },
      {
        type: "synthetic",
        description: "Build Lanes Byline",
        metadata: { source: "subagent", agent: "build/general", state: "completed" },
        text: "<background-result>long report</background-result>",
      },
      { type: "user", text: "Actually pause before pushing." },
    ];
    expect(turnStarters(messages)).toEqual([
      "- synthetic (goal): Continue toward objective: ship Wave 2.",
      "- synthetic (mail: urgent ask): Mail from PM: status check",
      "- synthetic (subagent: build/general completed): Build Lanes Byline",
      "- user: Actually pause before pushing.",
    ]);
  });

  test("slices after compaction when no idle follows and ignores failed compaction", () => {
    const afterCompaction: ContextMessage[] = [
      { type: "user", text: "before compaction" },
      { type: "compaction", status: "completed" },
      { type: "synthetic", text: "Checkpoint ready." },
    ];
    expect(turnStarters(afterCompaction)).toEqual(["- synthetic: Checkpoint ready."]);

    const failedCompaction: ContextMessage[] = [
      { type: "idle" },
      { type: "user", text: "user started turn" },
      { type: "compaction", status: "failed" },
      {
        type: "synthetic",
        metadata: { source: "question", state: "answered" },
        description: "Answered 1 question",
        text: "Yes, proceed.",
      },
    ];
    expect(turnStarters(failedCompaction)).toEqual([
      "- user: user started turn",
      "- synthetic (question: answered): Answered 1 question — Yes, proceed.",
    ]);
  });

  test("reads metadata.description fallback, bounds long text, and caps large lists", () => {
    const long = "x".repeat(220);
    const messages: ContextMessage[] = [
      { type: "synthetic", metadata: { source: "custom", description: "from metadata" } },
      { type: "user", text: long },
    ];
    const lines = turnStarters(messages);
    expect(lines[0]).toBe("- synthetic (custom): from metadata");
    expect(lines[1]?.endsWith("…")).toBe(true);
    expect((lines[1] ?? "").length).toBeLessThan(200);

    const many: ContextMessage[] = Array.from({ length: 15 }, (_, i) => ({ type: "user", text: `msg ${i + 1}` }));
    const capped = turnStarters(many);
    expect(capped).toHaveLength(13);
    expect(capped[4]).toBe("- … (3 more omitted)");
    expect(capped[0]).toBe("- user: msg 1");
    expect(capped[12]).toBe("- user: msg 15");
  });

  test("labels host automation user messages as automation rather than human user", () => {
    const messages: ContextMessage[] = [
      { type: "idle" },
      {
        type: "user",
        metadata: {
          automation: { id: "aut_1", name: "Nightly check", run: 4, dueAt: 1733875200000, late: false },
        },
        text: "Run scheduled health check.",
      },
      {
        type: "user",
        metadata: { automation: { id: "aut_2", run: 1, dueAt: 1733875200000, late: true } },
        text: "Fallback to id.",
      },
      {
        type: "user",
        metadata: { automation: true },
        text: "Boolean flag.",
      },
    ];
    expect(turnStarters(messages)).toEqual([
      "- automation (Nightly check): Run scheduled health check.",
      "- automation (aut_2): Fallback to id.",
      "- automation: Boolean flag.",
    ]);
  });
});

describe("lanes/server verify/decide injection", () => {
  type World = {
    parentDir: string;
    goal?: { ok: true; value: Goal.State | null } | { ok: false; error: string };
    workflowState?: { ok: true; value: { flow?: ReturnType<typeof start> } } | { ok: false; error: string };
    messages?: ContextMessage[];
    sessionGet?: (sessionID: string) => Effect.Effect<unknown, unknown>;
    update?: (input: { metadata: Record<string, unknown> }) => Effect.Effect<void>;
    models?: unknown[];
    childID?: string;
    goalCalls: number;
    captured: { prompt: string; agent: string }[];
  };

  async function mount(world: World) {
    let execute: Execute | undefined;
    const tools = new Map<string, Execute>();
    const storage = new Map<string, unknown>();
    const scope = await Effect.runPromise(Scope.make());
    const now = DateTime.makeUnsafe(Date.now());
    const ctx = {
      app: { channel: "test" },
      storage: {
        get: (key: string) => Effect.succeed(storage.get(key)),
        set: (key: string, value: unknown) => Effect.sync(() => storage.set(key, value)),
        remove: () => Effect.void,
        scan: ({ prefix }: { prefix: string }) =>
          Effect.succeed({
            entries: [...storage.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
          }),
      },
      event: { subscribe: () => Stream.empty },
      model: {
        list: () =>
          Effect.succeed({
            data: world.models ?? [
              { providerID: "local", id: "test-model", status: "active", variants: [], time: { released: 0 } },
            ],
          }),
      },
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          world.sessionGet
            ? world.sessionGet(sessionID)
            : Effect.succeed({
                id: sessionID,
                location: { directory: world.parentDir },
                time: { created: now, updated: now },
              }),
        update: world.update ?? (() => Effect.void),
        context: () => Effect.succeed(world.messages ?? []),
        compact: () => Effect.succeed({ id: "msg_c" }),
        wait: () => Effect.void,
      },
      rpc: Object.assign(
        (def: { readonly id: string }) => {
          if (def.id === Goal.Definition.id) {
            return {
              get: () => {
                world.goalCalls++;
                const g = world.goal ?? { ok: true, value: null };
                return g.ok ? Effect.succeed(g.value) : Effect.fail(new Error(g.error));
              },
            };
          }
          if (def.id === workflow.id) {
            return {
              state: () => {
                const w = world.workflowState ?? { ok: true, value: {} };
                return w.ok ? Effect.succeed(w.value) : Effect.fail(new Error(w.error));
              },
              link: () => Effect.succeed({}),
              events: { subscribe: () => Stream.empty },
            };
          }
          return {};
        },
        { register: () => Effect.void },
      ),
      tool: {
        transform: (fn: (editor: unknown) => void) =>
          Effect.sync(() =>
            fn({
              update: (name: string, edit: (tool: { input: unknown; execute: Execute }) => void) => {
                if (name !== "subagent") return;
                const tool = {
                  input: Schema.Struct({
                    agent: Schema.String,
                    description: Schema.String,
                    prompt: Schema.String,
                  }),
                  execute: (call: unknown, context: Progress) =>
                    Effect.gen(function* () {
                      world.captured.push(call as { prompt: string; agent: string });
                      if (world.childID) yield* context.progress({ sessionID: world.childID });
                      return { content: "launched", metadata: {} };
                    }),
                };
                edit(tool);
                execute = tool.execute;
              },
              add: (tool: { name: string; execute: Execute }) => tools.set(tool.name, tool.execute),
            }),
          ),
      },
    };
    const logger = Logger.layer([]);
    await Effect.runPromise(
      plugin.effect(ctx as never).pipe(Effect.provideService(Scope.Scope, scope), Effect.provide(logger)),
    );
    const context = {
      sessionID: "ses_parent",
      agent: "collab",
      messageID: "msg_1",
      id: "call_1",
      progress: () => Effect.void,
    };
    return {
      storage,
      tool: (name: string, input: Record<string, unknown>) => Effect.runPromise(tools.get(name)!(input, context)),
      call: (input: Record<string, unknown>) =>
        Effect.runPromise(execute!(input, context).pipe(Effect.provide(logger))),
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  }

  test.each(["steering", "unindexed", "concurrent", "pin", "anchor"])("named quota routing: %s", async (scenario) => {
    const previous = { db: process.env.OPENCODE_DB, cache: process.env.XDG_CACHE_HOME };
    process.env.OPENCODE_DB = path.join(tempDir, `${scenario}.db`);
    process.env.XDG_CACHE_HOME = path.join(tempDir, scenario);
    const db = new Database(process.env.OPENCODE_DB);
    db.run(`
      CREATE TABLE session_v2(id TEXT, time_suspended INTEGER, time_busy INTEGER);
      CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
      CREATE TABLE session_part(message_id TEXT, ordinal INTEGER, data TEXT);
      CREATE TABLE session_inbox(session_id TEXT);
      INSERT INTO session_v2 VALUES ('ses_child',1,1);
    `);
    const astra = { providerID: "openai", id: "gpt-6.3-astra", variant: "xhigh" };
    const neon = { providerID: "agy", id: "gemini-4-neon", variant: "xhigh" };
    const child = {
      id: "ses_child",
      parentID: "ses_parent",
      agent: "build/general",
      model: astra,
      metadata: {} as Record<string, unknown>,
    };
    const flow = start(undefined, SAMPLE_WORKFLOW.replace("local/test-model", "openai/gpt-6.3-astra#xhigh"));
    const world: World = {
      parentDir: tempDir,
      goalCalls: 0,
      captured: [],
      childID: child.id,
      models: [astra, neon].map((model) => ({
        providerID: model.providerID,
        id: model.id,
        variants: [{ id: "xhigh" }, { id: "high" }],
        status: "active",
      })),
      workflowState: { ok: true, value: { flow: { ...flow, links: { [child.id]: 1 } } } },
      sessionGet: () => Effect.succeed(child),
      update: ({ metadata }) =>
        Effect.sync(() => {
          child.metadata = metadata;
        }),
    };
    const host = await mount(world);
    try {
      await writeProviderCache("openai", {
        account: scenario,
        fetchedAt: Date.now(),
        usage: { id: "openai", label: "OpenAI", windows: [{ label: "W", usedPercent: 20 }] },
      });
      const input = { agent: child.agent, description: "build", prompt: "delta", step: 1, lane: "builder" };
      await host.call({ ...input, fallback: [neon.id] });
      expect(child.metadata).toEqual({ lane: input.lane, laneFallback: [neon.id] });
      expect(world.captured[0]).not.toHaveProperty("fallback");
      if (scenario === "steering") {
        await host.call(input);
        expect(world.captured[1]).not.toHaveProperty("model");
      }
      db.run("UPDATE session_v2 SET time_suspended = NULL");
      if (scenario === "pin") {
        child.metadata.pinned = true;
        await host.call(input);
        expect(child.metadata.laneFallback).toEqual([neon.id]);
      }
      if (scenario === "anchor") {
        await host.call({ ...input, model: "openai/gpt-6.3-astra#high" });
        expect(host.storage.get(`anchor/${child.id}`)).toBe("openai/gpt-6.3-astra#xhigh");
        return;
      }
      await writeProviderCache("openai", {
        account: scenario,
        fetchedAt: Date.now(),
        usage: { id: "openai", label: "OpenAI", windows: [{ label: "W", usedPercent: 100 }] },
      });
      if (scenario === "pin") {
        await rejects(host.call(input), /No permitted fallback/u);
        delete child.metadata.pinned;
      }
      if (scenario === "unindexed") {
        host.storage.delete(`child/${child.parentID}/${child.id}`);
        await host.call({ ...input, sessionID: child.id });
      } else if (scenario === "concurrent") {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let reads = 0;
        world.sessionGet = () =>
          ++reads !== 2
            ? Effect.succeed(child)
            : Effect.promise(async () => {
                entered.resolve();
                await release.promise;
                return child;
              });
        const first = host.call(input);
        await entered.promise;
        try {
          await rejects(host.call(input), /still starting/u);
          await rejects(host.call({ ...input, lane: undefined, sessionID: child.id }), /already resuming/u);
          const outcomes = await Promise.all(
            ["lanes_close", "lanes_compact"].map((name) => host.tool(name, { lanes: [input.lane] })),
          );
          for (const outcome of outcomes) expect(outcome.content).toBe("skipped builder: running");
        } finally {
          release.resolve();
          await first;
        }
        expect(world.captured).toHaveLength(2);
      } else await host.call(input);
      expect(world.captured.at(-1)).toMatchObject({ sessionID: child.id, model: "agy/gemini-4-neon#xhigh" });
      child.model = neon;
      await host.call(input);
      expect(world.captured.at(-1)).not.toHaveProperty("model");
    } finally {
      await host.close();
      db.close();
      if (previous.db === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = previous.db;
      if (previous.cache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previous.cache;
    }
  });

  test("auto-injects <decide-context> for verify/decide and leaves other agents untouched", async () => {
    const plainDir = path.join(tempDir, "server-plain");
    mkdirSync(plainDir, { recursive: true });
    const world: World = {
      parentDir: plainDir,
      goal: {
        ok: true,
        value: {
          id: "goal_1",
          objective: "Finish Wave 2 cleanly",
          status: "active",
          rounds: 1,
          maxRounds: 6,
          boot: "b1",
          updatedAt: Date.now(),
        },
      },
      workflowState: { ok: true, value: { flow: start(undefined, SAMPLE_WORKFLOW) } },
      messages: [{ type: "idle" }, { type: "user", text: "Run decide on wave 2" }],
      goalCalls: 0,
      captured: [],
    };
    const host = await mount(world);
    try {
      await host.call({
        agent: "build/general",
        description: "regular lane",
        prompt: "Original build brief",
        model: "local/test-model",
      });
      expect(world.goalCalls).toBe(0);
      expect(world.captured[0]?.prompt).toBe("Original build brief");

      await host.call({
        agent: DECIDER,
        description: "critical call",
        prompt: "Original decide brief",
        model: "local/test-model",
      });
      expect(world.goalCalls).toBe(1);
      const prompt = world.captured[1]?.prompt ?? "";
      expect(prompt.startsWith("Original decide brief\n\n<decide-context>\n")).toBe(true);
      expect(prompt).toContain("Parent session: ses_parent");
      expect(prompt).toContain("Goal: active (rounds 1/6)");
      expect(prompt).toContain("Finish Wave 2 cleanly");
      expect(prompt).toContain(`Repo: ${plainDir} (not a git repo)`);
      expect(prompt).toContain("Workflow rev 1: Wave 2: lanes and byline");
      expect(prompt).toContain("- user: Run decide on wave 2");
      expect(prompt.endsWith("\n</decide-context>")).toBe(true);
    } finally {
      await host.close();
    }
  });

  test("degrades gracefully when goal and workflow RPCs fail", async () => {
    const plainDir = path.join(tempDir, "server-fail");
    mkdirSync(plainDir, { recursive: true });
    const world: World = {
      parentDir: plainDir,
      goal: { ok: false, error: "goal service down" },
      workflowState: { ok: false, error: "workflow service down" },
      messages: [],
      goalCalls: 0,
      captured: [],
    };
    const host = await mount(world);
    try {
      await host.call({
        agent: DECIDER,
        description: "critical call",
        prompt: "Check this",
        model: "local/test-model",
      });
      const prompt = world.captured[0]?.prompt ?? "";
      expect(prompt).toContain("Goal: unavailable: goal service down");
      expect(prompt).toContain("Workflow: unavailable: workflow state lookup failed");
      expect(prompt).toContain("Turn starters: none");
    } finally {
      await host.close();
    }
  });

  test("degrades cleanly when linked-child busy() throws or child lookup stalls", async () => {
    const plainDir = path.join(tempDir, "server-workflow-resilience");
    mkdirSync(plainDir, { recursive: true });
    const linkedFlow = { ...start(undefined, SAMPLE_WORKFLOW), links: { ses_child: 1 } };
    const now = DateTime.makeUnsafe(Date.now());
    const prevDb = process.env.OPENCODE_DB;
    process.env.OPENCODE_DB = path.join(tempDir, "missing-db-dir");
    mkdirSync(process.env.OPENCODE_DB, { recursive: true });
    try {
      const throwWorld: World = {
        parentDir: plainDir,
        workflowState: { ok: true, value: { flow: linkedFlow } },
        sessionGet: (id) =>
          Effect.succeed({
            id,
            location: { directory: plainDir },
            metadata: { lane: "lanes" },
            time: { created: now, updated: now },
          }),
        goalCalls: 0,
        captured: [],
      };
      const throwHost = await mount(throwWorld);
      try {
        await throwHost.call({
          agent: DECIDER,
          description: "critical call",
          prompt: "Check busy throw",
          model: "local/test-model",
        });
        const prompt = throwWorld.captured[0]?.prompt ?? "";
        expect(prompt).toContain("Check busy throw");
        expect(prompt).toContain("Workflow: unavailable:");
      } finally {
        await throwHost.close();
      }
    } finally {
      if (prevDb === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = prevDb;
    }

    const stallWorld: World = {
      parentDir: plainDir,
      workflowState: { ok: true, value: { flow: linkedFlow } },
      sessionGet: (id) =>
        id === "ses_child"
          ? Effect.never
          : Effect.succeed({
              id,
              location: { directory: plainDir },
              time: { created: now, updated: now },
            }),
      goalCalls: 0,
      captured: [],
    };
    const stallHost = await mount(stallWorld);
    try {
      await stallHost.call({
        agent: DECIDER,
        description: "critical call",
        prompt: "Check child stall",
        model: "local/test-model",
      });
      const prompt = stallWorld.captured[0]?.prompt ?? "";
      expect(prompt).toContain("Check child stall");
      expect(prompt).toContain("Workflow: unavailable: timed out after 3s");
    } finally {
      await stallHost.close();
    }
  }, 10_000);

  test("formatDecideContext renders complete deterministic block", () => {
    const out = formatDecideContext({
      parentSessionID: "ses_1",
      goal: { ok: true, value: null },
      workflow: { ok: true, value: {} },
      repo: { ok: true, value: { kind: "plain", directory: "/tmp/x" } },
      starters: { ok: true, value: [] },
    });
    expect(out).toBe(
      [
        "<decide-context>",
        "Parent session: ses_1",
        "Goal: none",
        "Repo: /tmp/x (not a git repo)",
        "Workflow: none",
        "Turn starters: none",
        "</decide-context>",
      ].join("\n"),
    );
  });
});
