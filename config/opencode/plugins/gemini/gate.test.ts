import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Gate } from "./gate.ts";
import { started, step } from "./server.ts";
import { Transcript } from "./transcript.ts";

const pluginsDir = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(pluginsDir, "../../..");
const opencodeDir = path.resolve(pluginsDir, "..");

const driverHead = `
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cages, ownerEnv } from "./plugins/gemini/agy.ts";
import { check, plan } from "./plugins/gemini/calls.ts";
import { Gate } from "./plugins/gemini/gate.ts";
import { Transcript } from "./plugins/gemini/transcript.ts";
import { secrets } from "./plugins/guard/paths.ts";

const home = process.env.HOME!;
const owner = { session: "ses_gate_test", agent: "review/general", directory: ${JSON.stringify(repoRoot)} };
const store = path.join(home, ".local", "share", "opencode-fixture");
const hookPath = path.join(import.meta.dir, "plugins", "gemini", "hook.ts");
const pathsFile = path.join(import.meta.dir, "plugins", "guard", "paths.ts");
const bun = Bun.which("bun")!;

const snap = async () => {
  const list = secrets();
  const steps = plan({ toolCallId: "snap", name: "run_command", rawInput: { CommandLine: "echo ok" } }, owner);
  if ("refuse" in steps) throw new Error(steps.refuse);
  const checked = await check(steps, owner);
  if ("refuse" in checked || !checked.overwrite) throw new Error("expected caged overwrite");
  return { list, overwrite: checked.overwrite };
};

writeFileSync(path.join(store, "opencode.db"), "fixture");
const base = await snap();
for (const suffix of ["-wal", "-shm"]) writeFileSync(path.join(store, "opencode.db" + suffix), "fixture");
const withSidecars = await snap();
for (const suffix of ["-wal", "-shm"]) rmSync(path.join(store, "opencode.db" + suffix));
const withoutSidecars = await snap();

const ordered = base.list.join("\\n") === base.list.toSorted().join("\\n");
const unique = new Set(base.list).size === base.list.length;
const sidecarsStable =
  JSON.stringify(base) === JSON.stringify(withSidecars) &&
  JSON.stringify(withSidecars) === JSON.stringify(withoutSidecars);
const dbNamesPresent = ["opencode.db", "opencode.db-wal", "opencode.db-shm"].every((name) =>
  base.list.includes(path.join(store, name)),
);

async function runHook(id: string, name: string, args: Record<string, unknown>) {
  const proc = Bun.spawn([bun, "--config=/dev/null", "--no-env-file", hookPath], {
    env: { ...process.env, [ownerEnv]: JSON.stringify(owner) },
    stdin: new Blob([JSON.stringify({ toolCall: { id, name, args } })]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.exitCode !== 0) throw new Error("hook failed: " + stderr);
  return JSON.parse(stdout) as { decision: string; overwrite?: { CommandLine?: string }; reason?: string };
}
`;

const driverBody = `
let rejectPermission = false;
const sources: { messageID: string; id: string }[] = [];
const permission = {
  assert: async (input: { source: { messageID: string; id: string } }) => {
    sources.push(input.source);
    if (rejectPermission) throw new Error("denied by policy");
  },
  list: async () => [],
  reply: async () => {},
} as unknown as ConstructorParameters<typeof Gate>[0];

const contexts: { messageID: string }[] = [];
const noopCatalog = async () =>
  new Map([
    [
      "grep",
      {
        name: "grep",
        description: "grep",
        input: {},
        execute: async (_input: unknown, context: { messageID: string }) => {
          contexts.push(context);
          return { content: "ok", output: "ok" };
        },
      },
    ],
  ]) as unknown as Awaited<ReturnType<ConstructorParameters<typeof Gate>[3]>>;

const gate = new Gate(permission, owner, new Transcript(() => {}), noopCatalog, Promise.resolve("msg_test"));
const callFor = (id: string, cmd = "echo ok") => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  name: "run_command",
  rawInput: { CommandLine: cmd },
});

const h1 = await runHook("call_1", "run_command", { CommandLine: "echo ok" });
const beforeEditHasSecret = Boolean(h1.overwrite?.CommandLine?.includes("papercut-live-secret"));
const beforeEditAllowed = await gate.judge(callFor("call_1"));

// Simulate a live hide-policy edit on disk while the same Gate instance stays cached in memory.
const originalPaths = readFileSync(pathsFile, "utf8");
const editedPaths = originalPaths.replace('".ssh",', '".ssh",\\n  ".config/papercut-live-secret",');
if (editedPaths === originalPaths) throw new Error("failed to patch fixture paths.ts");
writeFileSync(pathsFile, editedPaths);

const h2 = await runHook("call_2", "run_command", { CommandLine: "echo ok" });
const afterEditHasSecret = Boolean(h2.overwrite?.CommandLine?.includes("papercut-live-secret"));
const afterEditAllowed = await gate.judge(callFor("call_2"));

const missingAllowed = await gate.judge(callFor("call_3"));
const missingReason = gate.take().join("\\n");

mkdirSync(cages, { recursive: true });
writeFileSync(path.join(cages, "call_4"), JSON.stringify({ CommandLine: "echo ok" }));
const differsAllowed = await gate.judge(callFor("call_4"));
const differsReason = gate.take().join("\\n");
const differsMarkerRemoved = !existsSync(path.join(cages, "call_4"));

await runHook("call_5", "run_command", { CommandLine: "echo ok" });
rejectPermission = true;
const permissionRejectAllowed = await gate.judge(callFor("call_5"));
gate.take();
rejectPermission = false;

const secretDir = path.join(home, ".config", "papercut-live-secret");
mkdirSync(secretDir, { recursive: true });
const secretFile = path.join(secretDir, "token.txt");
writeFileSync(secretFile, "secret");
const grep = { pattern: "secret", path: secretFile };
const bridgedApproved = await gate.judge({
  sessionUpdate: "tool_call",
  toolCallId: "call_6",
  name: "mcp_opencode_grep",
  rawInput: grep,
});
if (!bridgedApproved) throw new Error("expected bridged approval before call check");
const bridgedResult = await gate.call("grep", grep);
const bridgedReason = bridgedResult.content.map((item) => (item.type === "text" ? item.text : "")).join("\\n");

const readFor = (id: string) => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  name: "read_file",
  rawInput: { Path: path.join(owner.directory, "AGENTS.md") },
});
const plainReadAllowed = await gate.judge(readFor("call_8"));
gate.take();
const plainReadSources = sources.filter((source) => source.id === "call_8");

const plainGrep = { pattern: "Dotfiles", path: path.join(owner.directory, "AGENTS.md") };
const bridge = (id: string) => ({ sessionUpdate: "tool_call", toolCallId: id, name: "mcp_opencode_grep", rawInput: plainGrep });
const plainGrepApproved = await gate.judge(bridge("call_11"));
const plainGrepResult = await gate.call("grep", plainGrep);
const plainGrepContexts = contexts.map((context) => context.messageID);

const unstamped = new Gate(permission, owner, new Transcript(() => {}), noopCatalog, undefined);
const unstampedReadAllowed = await unstamped.judge(readFor("call_12"));
const unstampedReadReason = unstamped.take().join("\\n");
const unstampedGrepApproved = await unstamped.judge(bridge("call_13"));
const unstampedGrepReason = unstamped.take().join("\\n");
await unstamped.call("grep", plainGrep);
const unstampedGrepRan = contexts.length !== plainGrepContexts.length;
writeFileSync(path.join(cages, "call_9"), JSON.stringify({ Path: "/etc/hostname" }));
const unexpectedAllowed = await gate.judge(readFor("call_9"));
const unexpectedReason = gate.take().join("\\n");
writeFileSync(path.join(cages, "call_10"), "{}", { mode: 0o000 });
const unreadableAllowed = await gate.judge(readFor("call_10"));
gate.take();

writeFileSync(pathsFile, "export const broken = (;");
const brokenAllowed = await gate.judge(callFor("call_7"));
const brokenCheckerReason = gate.take().join("\\n");

console.log(
  JSON.stringify({
    ordered,
    unique,
    sidecarsStable,
    dbNamesPresent,
    beforeEditAllowed,
    beforeEditHasSecret,
    afterEditHasSecret,
    afterEditAllowed,
    missingRefused: !missingAllowed,
    missingReason,
    differsRefused: !differsAllowed,
    differsReason,
    differsMarkerRemoved,
    permissionRejectRefused: !permissionRejectAllowed,
    bridgedEditBlocked: Boolean(bridgedResult.isError),
    bridgedReason,
    plainReadAllowed,
    plainReadSources,
    plainGrepApproved,
    plainGrepFailed: Boolean(plainGrepResult.isError),
    plainGrepContexts,
    unstampedReadRefused: !unstampedReadAllowed,
    unstampedReadReason,
    unstampedGrepRefused: !unstampedGrepApproved,
    unstampedGrepReason,
    unstampedGrepRan,
    unexpectedRefused: !unexpectedAllowed,
    unexpectedReason,
    unreadableRefused: !unreadableAllowed,
    brokenCheckerRefused: !brokenAllowed,
    brokenCheckerReason,
  }),
);
`;

function prepareFixture(root: string) {
  const fakeHome = path.join(root, "home");
  const fakePlugins = path.join(root, "plugins");
  mkdirSync(path.join(fakeHome, ".local", "share", "opencode-fixture"), { recursive: true });
  mkdirSync(path.join(fakeHome, ".config", "opencode"), { recursive: true });
  mkdirSync(path.join(fakeHome, ".claude-z"), { recursive: true });
  mkdirSync(path.join(fakeHome, ".claude-a"), { recursive: true });
  writeFileSync(path.join(fakeHome, ".config", "opencode", "service-b.json"), "{}");
  writeFileSync(path.join(fakeHome, ".config", "opencode", "service-a.json"), "{}");
  cpSync(path.join(pluginsDir, "gemini"), path.join(fakePlugins, "gemini"), { recursive: true });
  cpSync(path.join(pluginsDir, "guard"), path.join(fakePlugins, "guard"), { recursive: true });
  cpSync(path.join(pluginsDir, "question"), path.join(fakePlugins, "question"), { recursive: true });
  const driver = path.join(root, "driver.ts");
  writeFileSync(driver, `${driverHead}\n${driverBody}`);
  return { fakeHome, driver };
}

function runIsolatedProbe(): Record<string, unknown> {
  const root = mkdtempSync("/tmp/opencode/gemini-gate-test.");
  try {
    const { fakeHome, driver } = prepareFixture(root);
    const bun = Bun.which("bun")!;
    const proc = Bun.spawnSync([bun, "--config=/dev/null", "--no-env-file", driver], {
      cwd: root,
      env: {
        ...process.env,
        HOME: fakeHome,
        XDG_STATE_HOME: path.join(fakeHome, ".local", "state"),
        XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
        NODE_PATH: path.join(opencodeDir, "node_modules"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error(`probe failed (${proc.exitCode}):\n${proc.stderr.toString()}`);
    const parsed: unknown = JSON.parse(proc.stdout.toString().trim());
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("probe did not return an object");
    }
    return Object.fromEntries(Object.entries(parsed));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("gemini caged shell handshake", () => {
  test("canonicalizes secrets across sidecar churn, stays aligned across live hide edits, and fails closed", () => {
    const result = runIsolatedProbe();
    expect(result.ordered).toBe(true);
    expect(result.unique).toBe(true);
    expect(result.sidecarsStable).toBe(true);
    expect(result.dbNamesPresent).toBe(true);
    expect(result.beforeEditAllowed).toBe(true);
    expect(result.beforeEditHasSecret).toBe(false);
    expect(result.afterEditHasSecret).toBe(true);
    expect(result.afterEditAllowed).toBe(true);
    expect(result.missingRefused).toBe(true);
    expect(String(result.missingReason)).toContain("left no record of rewriting this call for guard");
    expect(result.differsRefused).toBe(true);
    expect(String(result.differsReason)).toContain("rewrote this call differently than guard requires now");
    expect(result.differsMarkerRemoved).toBe(true);
    expect(result.permissionRejectRefused).toBe(true);
    expect(result.bridgedEditBlocked).toBe(true);
    expect(String(result.bridgedReason)).toContain("hidden from read-only agents");
    expect(result.plainReadAllowed).toBe(true);
    expect(result.plainReadSources).toEqual([{ type: "tool", messageID: "msg_test", id: "call_8" }]);
    expect(result.plainGrepApproved).toBe(true);
    expect(result.plainGrepFailed).toBe(false);
    expect(result.plainGrepContexts).toEqual(["msg_test"]);
    expect(result.unstampedReadRefused).toBe(true);
    expect(String(result.unstampedReadReason)).toContain("no assistant message for this request");
    expect(result.unstampedGrepRefused).toBe(true);
    expect(String(result.unstampedGrepReason)).toContain("no assistant message for this request");
    expect(result.unstampedGrepRan).toBe(false);
    expect(result.unexpectedRefused).toBe(true);
    expect(String(result.unexpectedReason)).toContain("rewrote this call differently than guard requires now");
    expect(result.unreadableRefused).toBe(true);
    expect(result.brokenCheckerRefused).toBe(true);
    expect(String(result.brokenCheckerReason)).toContain("guard check failed");
  });
});

describe("gemini step message", () => {
  test("resolves a waiter with its own session's next step and ends it with its request", async () => {
    const mine = step("ses_mine", new AbortController().signal);
    let settled: string | undefined = "pending";
    void mine.then((message) => (settled = message));
    started("ses_other", "msg_other");
    await Bun.sleep(0);
    expect(settled).toBe("pending");
    started("ses_mine", "msg_mine");
    expect(await mine).toBe("msg_mine");

    const ended = new AbortController();
    const dropped = step("ses_mine", ended.signal);
    ended.abort();
    expect(await dropped).toBeUndefined();
  });
});

describe("gemini gate stop", () => {
  test("settles a bridged call stopped while it waits for the step", async () => {
    let ran = false;
    const grep = {
      id: "grep",
      execute: async () => {
        ran = true;
        return { output: "ok" };
      },
    };
    const owner = { session: "ses_stop", agent: "build/general", directory: repoRoot };
    const permission = {} as ConstructorParameters<typeof Gate>[0];
    const gate: Gate = new Gate(
      permission,
      owner,
      new Transcript(() => {}),
      async () => {
        await gate.stop();
        return new Map([["grep", grep]]) as unknown as Awaited<ReturnType<ConstructorParameters<typeof Gate>[3]>>;
      },
      new Promise<never>(() => {}),
    );
    const input = { pattern: "stop" };
    const call = { sessionUpdate: "tool_call", toolCallId: "call_stop", name: "mcp_opencode_grep", rawInput: input };
    expect(await gate.judge(call)).toBe(true);
    const result = await gate.call("grep", input);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "The user declined this tool call" }]);
    expect(ran).toBe(false);
  }, 1_000);
});
