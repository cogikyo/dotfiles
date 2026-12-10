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
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownerEnv, rewrites } from "./plugins/gemini/agy.ts";
import { Gate } from "./plugins/gemini/gate.ts";
import { Transcript } from "./plugins/gemini/transcript.ts";
import { secrets } from "./plugins/guard/paths.ts";

const home = process.env.HOME!;
const owner = { session: "ses_gate_test", agent: "review/general", directory: ${JSON.stringify(repoRoot)} };
const store = path.join(home, ".local", "share", "opencode-fixture");
const hookPath = path.join(import.meta.dir, "plugins", "gemini", "hook.ts");
const pathsFile = path.join(import.meta.dir, "plugins", "guard", "paths.ts");
const bun = Bun.which("bun")!;

writeFileSync(path.join(store, "opencode.db"), "fixture");
const base = secrets();
for (const suffix of ["-wal", "-shm"]) writeFileSync(path.join(store, "opencode.db" + suffix), "fixture");
const withSidecars = secrets();
for (const suffix of ["-wal", "-shm"]) rmSync(path.join(store, "opencode.db" + suffix));
const withoutSidecars = secrets();

const ordered = base.join("\\n") === base.toSorted().join("\\n");
const unique = new Set(base).size === base.length;
const sidecarsStable =
  JSON.stringify(base) === JSON.stringify(withSidecars) &&
  JSON.stringify(withSidecars) === JSON.stringify(withoutSidecars);
const dbNamesPresent = ["opencode.db", "opencode.db-wal", "opencode.db-shm"].every((name) =>
  base.includes(path.join(store, name)),
);

async function runHook(id: string, name: string, args: Record<string, unknown>, agent = owner.agent) {
  const proc = Bun.spawn([bun, "--config=/dev/null", "--no-env-file", hookPath], {
    env: { ...process.env, [ownerEnv]: JSON.stringify({ ...owner, agent }) },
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
  return JSON.parse(stdout) as { decision: string; overwrite?: { CommandLine?: string; Path?: string }; reason?: string };
}
`;

const driverBody = `
let rejectPermission = false;
const grants: { action: string; resources: string[]; source: { messageID: string; id: string } }[] = [];
const permission = {
  assert: async (input: { action: string; resources: string[]; source: { messageID: string; id: string } }) => {
    grants.push(input);
    if (rejectPermission) throw new Error("denied by policy");
  },
  list: async () => [],
  reply: async () => {},
} as unknown as ConstructorParameters<typeof Gate>[0];

const contexts: { messageID: string }[] = [];
const noopCatalog = async () =>
  ({
    direct: new Map([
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
    ]),
    scripted: undefined,
  }) as unknown as Awaited<ReturnType<ConstructorParameters<typeof Gate>[3]>>;

const gate = new Gate(permission, owner, new Transcript(() => {}), noopCatalog, Promise.resolve("msg_test"));
const shellCall = (id: string, cmd = "echo ok") => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  name: "run_command",
  rawInput: { CommandLine: cmd },
});
const readCall = (id: string, target: string) => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  name: "read_file",
  rawInput: { Path: target },
});

const ghDir = path.join(home, ".config", "gh");
mkdirSync(ghDir, { recursive: true });
const ghFile = path.join(ghDir, "hosts.yml");
writeFileSync(ghFile, "token: secret");

const writeTarget = "/tmp/opencode/gemini-gate-test-note.txt";
const cdCmd = "cd /tmp/opencode && echo ok";
const agentsFile = path.join(owner.directory, "AGENTS.md");
const linkPath = path.join(home, "agents-link.md");
symlinkSync(agentsFile, linkPath);

const secretDir = path.join(home, ".config", "papercut-live-secret");
mkdirSync(secretDir, { recursive: true });
const secretFile = path.join(secretDir, "token.txt");
writeFileSync(secretFile, "secret");

const [
  scoutWebShell,
  browserShell,
  plainShellHook,
  rmHook,
  commitHook,
  ghReadHook,
  writeHook,
  cdHook,
  symlinkHook,
  beforeEditHook,
] = await Promise.all([
  runHook("call_sw", "run_command", { CommandLine: "echo ok" }, "scout/web"),
  runHook("call_vb", "run_command", { CommandLine: "echo ok" }, "verify/browser"),
  runHook("call_plain", "run_command", { CommandLine: "echo ok" }),
  runHook("call_rm", "run_command", { CommandLine: "rm -rf /home/cullyn/x" }),
  runHook("call_commit", "run_command", { CommandLine: "git commit -m x" }),
  runHook("call_gh", "read_file", { Path: ghFile }),
  runHook("call_write", "write_file", { Path: writeTarget, Content: "note" }),
  runHook("call_cd_ok", "run_command", { CommandLine: cdCmd }),
  runHook("call_sym", "read_file", { Path: linkPath }),
  runHook("call_live_1", "read_file", { Path: secretFile }),
]);

const [
  plainShellAllowed,
  rmAllowed,
  commitAllowed,
  ghReadAllowed,
  writeAllowed,
  cdAllowed,
  symlinkAllowed,
  beforeEditAllowed,
] = await Promise.all([
  gate.judge(shellCall("call_plain", "echo ok")),
  gate.judge(shellCall("call_rm", "rm -rf /home/cullyn/x")),
  gate.judge(shellCall("call_commit", "git commit -m x")),
  gate.judge(readCall("call_gh", ghFile)),
  gate.judge({
    sessionUpdate: "tool_call",
    toolCallId: "call_write",
    name: "write_file",
    rawInput: { Path: writeTarget, Content: "note" },
  }),
  gate.judge(shellCall("call_cd_ok", cdCmd)),
  gate.judge(readCall("call_sym", linkPath)),
  gate.judge(readCall("call_live_1", secretFile)),
]);
const preEditReasons = gate.take().join("\\n");
const writeActions = grants.filter((grant) => grant.source.id === "call_write").map((grant) => grant.action);

const missingAllowed = await gate.judge(shellCall("call_cd_missing", cdCmd));
const missingReason = gate.take().join("\\n");

mkdirSync(rewrites, { recursive: true });
writeFileSync(path.join(rewrites, "call_cd_differs"), JSON.stringify({ CommandLine: "echo wrong" }));
const differsAllowed = await gate.judge(shellCall("call_cd_differs", cdCmd));
const differsReason = gate.take().join("\\n");
const differsMarkerRemoved = !existsSync(path.join(rewrites, "call_cd_differs"));

const originalPaths = readFileSync(pathsFile, "utf8");
const editedPaths = originalPaths.replace('".ssh",', '".ssh",\\n  ".config/papercut-live-secret",');
if (editedPaths === originalPaths) throw new Error("failed to patch fixture paths.ts");
writeFileSync(pathsFile, editedPaths);

const afterEditHook = await runHook("call_live_2", "read_file", { Path: secretFile });
const afterEditAllowed = await gate.judge(readCall("call_live_2", secretFile));
const afterEditReason = gate.take().join("\\n");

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

rejectPermission = true;
const permissionRejectAllowed = await gate.judge(shellCall("call_5", "echo ok"));
gate.take();
rejectPermission = false;

const plainReadAllowed = await gate.judge(readCall("call_8", agentsFile));
gate.take();
const plainReadSources = grants.filter((grant) => grant.source.id === "call_8").map((grant) => grant.source);

const plainGrep = { pattern: "Dotfiles", path: agentsFile };
const bridge = (id: string) => ({ sessionUpdate: "tool_call", toolCallId: id, name: "mcp_opencode_grep", rawInput: plainGrep });
const plainGrepApproved = await gate.judge(bridge("call_11"));
const plainGrepResult = await gate.call("grep", plainGrep);
const plainGrepContexts = contexts.map((context) => context.messageID);

const unstamped = new Gate(permission, owner, new Transcript(() => {}), noopCatalog, undefined);
const unstampedReadAllowed = await unstamped.judge(readCall("call_12", agentsFile));
const unstampedReadReason = unstamped.take().join("\\n");
const unstampedGrepApproved = await unstamped.judge(bridge("call_13"));
const unstampedGrepReason = unstamped.take().join("\\n");
await unstamped.call("grep", plainGrep);
const unstampedGrepRan = contexts.length !== plainGrepContexts.length;

writeFileSync(path.join(rewrites, "call_9"), JSON.stringify({ Path: "/etc/hostname" }));
const unexpectedAllowed = await gate.judge(readCall("call_9", agentsFile));
const unexpectedReason = gate.take().join("\\n");
writeFileSync(path.join(rewrites, "call_10"), "{}", { mode: 0o000 });
const unreadableAllowed = await gate.judge(readCall("call_10", agentsFile));
gate.take();

writeFileSync(pathsFile, "export const broken = (;");
const brokenAllowed = await gate.judge(shellCall("call_7", "echo ok"));
const brokenCheckerReason = gate.take().join("\\n");

console.log(
  JSON.stringify({
    secrets: { ordered, unique, sidecarsStable, dbNamesPresent },
    denied: { scoutWeb: scoutWebShell, browser: browserShell },
    shell: {
      plain: [plainShellHook.decision, plainShellHook.overwrite, plainShellAllowed],
      rm: [rmHook.decision, !rmAllowed],
      commit: [commitHook.decision, !commitAllowed],
      cd: [cdHook.overwrite, cdAllowed],
    },
    reads: {
      gh: [ghReadHook.decision, !ghReadAllowed],
      symlink: [symlinkHook.overwrite, symlinkAllowed],
      before: [beforeEditHook.decision, beforeEditAllowed],
      after: [afterEditHook.decision, !afterEditAllowed, afterEditReason],
      plain: [plainReadAllowed, plainReadSources],
    },
    preEditReasons,
    write: [writeHook.decision, writeAllowed, writeActions],
    markers: {
      missing: [!missingAllowed, missingReason],
      differs: [!differsAllowed, differsReason, differsMarkerRemoved],
      unexpected: [!unexpectedAllowed, unexpectedReason],
      unreadable: !unreadableAllowed,
    },
    bridged: {
      blocked: [Boolean(bridgedResult.isError), bridgedReason],
      plain: [plainGrepApproved, Boolean(plainGrepResult.isError), plainGrepContexts],
    },
    unstamped: {
      read: [!unstampedReadAllowed, unstampedReadReason],
      grep: [!unstampedGrepApproved, unstampedGrepReason, unstampedGrepRan],
    },
    permissionRejectRefused: !permissionRejectAllowed,
    broken: [!brokenAllowed, brokenCheckerReason],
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

describe("gemini guard handshake", () => {
  test("enforces unified shell rules, confines reads across live edits, checks edit permissions, and validates rewrite markers", () => {
    const result = runIsolatedProbe();
    expect(result.secrets).toEqual({ ordered: true, unique: true, sidecarsStable: true, dbNamesPresent: true });
    expect(result.denied).toEqual({
      scoutWeb: { decision: "deny", reason: "`scout/web` cannot run shell commands" },
      browser: { decision: "deny", reason: "`verify/browser` cannot run shell commands" },
    });
    expect(result.shell).toEqual({
      plain: ["force_ask", null, true],
      rm: ["deny", true],
      commit: ["deny", true],
      cd: [{ CommandLine: "cd -- '/tmp/opencode' && echo ok" }, true],
    });
    expect(result.reads).toEqual({
      gh: ["deny", true],
      symlink: [{ Path: path.join(repoRoot, "AGENTS.md") }, true],
      before: ["force_ask", true],
      after: ["deny", true, expect.stringContaining("hidden from agents")],
      plain: [true, [{ type: "tool", messageID: "msg_test", id: "call_8" }]],
    });
    expect(String(result.preEditReasons)).toContain("/tmp/opencode/");
    expect(String(result.preEditReasons)).toContain("children may not run `git commit`");
    expect(String(result.preEditReasons)).toContain("hidden from agents");
    expect(result.write).toEqual(["force_ask", true, ["external_directory", "edit"]]);
    expect(result.markers).toEqual({
      missing: [true, expect.stringContaining("left no record of rewriting this call for guard")],
      differs: [true, expect.stringContaining("rewrote this call differently than guard requires now"), true],
      unexpected: [true, expect.stringContaining("rewrote this call differently than guard requires now")],
      unreadable: true,
    });
    expect(result.bridged).toEqual({
      blocked: [true, expect.stringContaining("hidden from agents")],
      plain: [true, false, ["msg_test"]],
    });
    expect(result.unstamped).toEqual({
      read: [true, expect.stringContaining("no assistant message for this request")],
      grep: [true, expect.stringContaining("no assistant message for this request"), false],
    });
    expect(result.permissionRejectRefused).toBe(true);
    expect(result.broken).toEqual([true, expect.stringContaining("guard check failed")]);
  }, 15_000);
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
        return { direct: new Map([["grep", grep]]), scripted: undefined } as unknown as Awaited<
          ReturnType<ConstructorParameters<typeof Gate>[3]>
        >;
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
