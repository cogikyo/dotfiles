import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const driver = path.join(import.meta.dir, "fixtures", "turns.ts");
const late = "These OpenCode tool calls finished after your previous turn ended:\n[mcp_opencode_workflow result]";
const parked = { text: "", calls: ["workflow"], finish: "tool-calls" };

let results: Record<string, Record<string, unknown>> = {};

beforeAll(() => {
  const root = mkdtempSync(path.join(tmpdir(), "agy-turn-test."));
  try {
    const proc = Bun.spawnSync([Bun.which("bun") ?? "bun", "--config=/dev/null", "--no-env-file", driver], {
      cwd: root,
      env: { ...process.env, TURN_TEST_ROOT: root, XDG_STATE_HOME: path.join(root, "state") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    if (proc.exitCode !== 0) throw new Error(`turn driver failed (${proc.exitCode}):\n${proc.stderr.toString()}`);
    results = JSON.parse(proc.stdout.toString().trim());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("agy turn", () => {
  test("without a transcript keeps tool pauses context-only and reports summed usage without guessing cache reads", () => {
    expect(results.accounting.pause).toEqual({
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_use" },
      usage: { inputTokens: { total: 90, noCache: 90 }, outputTokens: {} },
    });
    expect(results.accounting.final).toEqual({
      type: "finish",
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: {
        inputTokens: { total: 120, noCache: 120, cacheWrite: 0 },
        outputTokens: { total: 30, text: 20, reasoning: 10 },
      },
      providerMetadata: { agy: { usage: { input: 50, output: 20, reasoning: 10, cache: { read: 180, write: 7 } } } },
    });
  });

  test("generate forwards uncapped usage only when the agent reports it", () => {
    expect(results.accounting.generated).toEqual({
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 149, text: 149, reasoning: 0 },
      },
      providerMetadata: { agy: { usage: { input: 10, output: 175, reasoning: 25, cache: { read: 0, write: 0 } } } },
    });
    expect(results.accounting.missing).toEqual({
      usage: { inputTokens: { total: 150, noCache: 150 }, outputTokens: {} },
    });
  });

  test("answers a waiting call in the same agy process", () => {
    expect(results.live).toEqual({
      first: parked,
      second: { text: "got workflow ok", calls: [], finish: "stop" },
      processes: 1,
      registry: [],
    });
  });

  test("disarms the deadline on a match and resumes cold when it fires late", () => {
    const { second, ...rest } = results.forward;
    expect(rest).toEqual({ first: parked, disarmed: true, sessions: 1, processes: 2, registry: [] });
    expect(second).toEqual({ text: expect.stringContaining(`${late}\nworkflow ok`), calls: [], finish: "stop" });
  });

  test("holds the lane until a cancelled agy exits, then resumes", () => {
    expect(results.reverse).toEqual({
      held: true,
      oldAliveAtOpen: false,
      shared: true,
      second: { text: expect.stringContaining("new message"), calls: [], finish: "stop" },
      registry: [],
    });
  });

  test("drops a turn whose prompt settles while parked and sends the late result as text", () => {
    const { second, ...rest } = results.settle;
    expect(rest).toEqual({ first: parked, released: true, sessions: 1, processes: 2, registry: [] });
    expect(second).toEqual({
      text: expect.stringContaining(`${late}\nworkflow ok (token 9182)`),
      calls: [],
      finish: "stop",
    });
  });

  test("refuses a second concurrent call without leaving its approval behind", () => {
    expect(results.double).toEqual({
      first: parked,
      second: { text: "double done", calls: [], finish: "stop" },
      concurrent: ["workflow ok", "OpenCode runs one tool call at a time; call it again after the last one returns"],
      repeat: "OpenCode approved no pending `workflow` call",
    });
  });

  test("signs in on the next turn after a slow keyring", () => {
    expect(results.keyring).toEqual({ text: expect.stringContaining("hello"), calls: [], finish: "stop" });
  });
});
