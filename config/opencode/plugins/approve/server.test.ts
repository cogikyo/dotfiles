import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { ToolStateCompleted, ToolStateRunning } from "@opencode/schema/session-message";
import { create } from "./server.ts";

type Result = { readonly content: unknown; readonly metadata?: Record<string, unknown> };
type Execute = (input: unknown, context: unknown) => Effect.Effect<Result, unknown>;

const dir = mkdtempSync(path.join(tmpdir(), "approve-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const id = "0123456789abcdef0123456789abcdef";
const record = Buffer.from(
  JSON.stringify({
    id,
    argv: ["pacman", "-Syu"],
    claim: { reason: "update", session: "ses_a" },
    exe: "/usr/bin/pacman",
    expires: 1765152900,
    flags: [{ arg: 0, kind: "exe-writable", path: "/usr/bin" }],
    host: "costello",
  }),
).toString("base64url");
const unit = `turnkey-${id}.service`;
const pending = JSON.stringify({ event: "pending", id, record });

let count = 0;
function fake(body: string) {
  const file = path.join(dir, `turnkey-${++count}`);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

async function load(bin: string, parentID?: string) {
  let execute: Execute | undefined;
  const ctx = {
    tool: {
      transform: (fn: (editor: unknown) => void) =>
        Effect.sync(() => fn({ add: (tool: { execute: Execute }) => (execute = tool.execute) })),
    },
    session: { get: () => Effect.succeed({ id: "ses_a", ...(parentID && { parentID }) }) },
    permission: { assert: () => Effect.void },
  };
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(
    create(bin)
      .effect(ctx as never)
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const updates: Record<string, unknown>[] = [];
  const context = {
    sessionID: "ses_a",
    agent: "collab",
    messageID: "msg_a",
    id: "call_a",
    progress: (update: Record<string, unknown>) => Effect.sync(() => updates.push(update)),
  };
  const call = () => execute!({ argv: ["pacman", "-Syu"], reason: "update" }, context);
  return { call, updates };
}

async function run(body: string, parentID?: string) {
  const { call, updates } = await load(fake(body), parentID);
  return { exit: await Effect.runPromiseExit(call()), updates };
}

function content(exit: Exit.Exit<Result, unknown>) {
  if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value.content;
}

function failure(exit: Exit.Exit<Result, unknown>) {
  const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  return error instanceof Error ? error.message : String(error);
}

describe("approve outcomes", () => {
  test("success reports the exit, journal pointer, and output tail", async () => {
    const { exit, updates } = await run(
      [
        `echo '${pending}'`,
        `echo '${JSON.stringify({ event: "running", id, unit })}'`,
        `echo '${JSON.stringify({ event: "done", id, unit, result: "success", code: "exited", status: 0 })}'`,
        `echo '${JSON.stringify({ event: "output", text: "\u001b[1mupgraded\u001b[0m 3 packages\n" })}'`,
      ].join("\n"),
    );
    expect(content(exit)).toBe(
      ["approved and ran: exit 0", `Log: journalctl -u ${unit}`, "", "Output:", "upgraded 3 packages"].join("\n"),
    );
    expect(updates).toEqual([
      {
        phase: "pending",
        id,
        argv: ["pacman", "-Syu"],
        exe: "/usr/bin/pacman",
        flags: [{ arg: 0, kind: "exe-writable", path: "/usr/bin" }],
        expires: 1765152900,
      },
      { phase: "running", id, unit },
    ]);
  });

  test("denied", async () => {
    const { exit } = await run(`echo '${pending}'; echo '{"event":"denied","id":"${id}"}'`);
    expect(content(exit)).toBe("denied");
  });

  test("expired", async () => {
    const { exit } = await run(`echo '${pending}'; echo '{"event":"expired","id":"${id}"}'`);
    expect(content(exit)).toBe("expired after 15 min");
  });

  test("error event", async () => {
    const { exit } = await run(`echo '{"event":"error","error":"cooldown","detail":"until 14:32"}'; exit 1`);
    expect(content(exit)).toBe(
      "turnkey error: cooldown until 14:32; recent denials started a cooldown; wait it out and ask the user before retrying",
    );
  });

  test("a lost connection always leaves the outcome unknown", async () => {
    const running = JSON.stringify({ event: "running", id, unit });
    const stopping = `echo '{"event":"error","error":"stopping"}'`;
    const advice = `the outcome is unknown and the command may have run as ${unit}; check systemctl status ${unit} or journalctl -u ${unit} before asking again`;
    const pendingOnly = await run(`echo '${pending}'; ${stopping}`);
    expect(content(pendingOnly.exit)).toBe(`turnkey error: stopping; ${advice}`);
    const started = await run(`echo '${pending}'; echo '${running}'; ${stopping}`);
    expect(content(started.exit)).toBe([`turnkey error: stopping; ${advice}`, `Log: journalctl -u ${unit}`].join("\n"));
    const attached = await run(`echo '{"event":"error","id":"${id}","error":"stopping"}'`);
    expect(content(attached.exit)).toBe(`turnkey error: stopping; ${advice}`);
    const anonymous = await run(`echo '{"event":"error","error":"disconnected"}'; exit 1`);
    expect(content(anonymous.exit)).toBe(
      "turnkey error: disconnected; the outcome is unknown; run `turnkey status` and `systemctl list-units 'turnkey-*'` before asking again",
    );
  });

  test("client connection failure", async () => {
    const { exit } = await run(`echo "turnkey: connect /run/turnkey/sock: no such file or directory" >&2; exit 1`);
    expect(failure(exit)).toBe(
      "turnkey exited 1 without a result: turnkey: connect /run/turnkey/sock: no such file or directory",
    );
  });

  test("a journal read failure keeps the exit status", async () => {
    const { exit } = await run(
      [
        `echo '${JSON.stringify({ event: "done", id, unit, result: "exit-code", code: "exited", status: 3 })}'`,
        `echo '{"event":"output","error":"journal: permission denied"}'`,
      ].join("\n"),
    );
    expect(content(exit)).toBe(
      [
        "approved and ran: exit 3",
        `Log: journalctl -u ${unit}`,
        "",
        "Output unavailable: journal: permission denied",
      ].join("\n"),
    );
  });
});

describe("approve contracts", () => {
  test("progress and result metadata fit the host's tool-state schemas", async () => {
    const running = JSON.stringify({ event: "running", id, unit });
    const ends = [
      `echo '${pending}'; echo '${running}'; echo '${JSON.stringify({ event: "done", id, unit, result: "signal", code: "killed", status: 9 })}'`,
      `echo '${pending}'; echo '{"event":"denied","id":"${id}"}'`,
      `echo '${pending}'; echo '{"event":"expired","id":"${id}"}'`,
      `echo '${pending}'; echo '{"event":"failed","id":"${id}"}'`,
      `echo '{"event":"error","error":"not-found"}'; exit 1`,
      `echo '{"event":"error","error":"unreachable"}'; exit 1`,
    ];
    const runs = await Promise.all(ends.map((body) => run(body)));
    for (const { exit, updates } of runs) {
      for (const metadata of updates) ToolStateRunning.make({ status: "running", input: {}, metadata });
      if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
      const { content: text, metadata } = exit.value;
      ToolStateCompleted.make({
        status: "completed",
        input: {},
        content: [{ type: "text", text: String(text) }],
        metadata,
      });
    }
  });
  test("child sessions are refused", async () => {
    const marker = path.join(dir, "child-ran");
    const { exit } = await run(`touch '${marker}'`, "ses_parent");
    expect(failure(exit)).toMatch(/^approve is for top-level sessions only/);
    expect(existsSync(marker)).toBe(false);
  });

  test("abort kills the client", async () => {
    const pid = path.join(dir, "abort-pid");
    const { call, updates } = await load(fake(`echo $$ > '${pid}'; echo '${pending}'; exec sleep 60`));
    const fiber = Effect.runFork(call());
    for (let tries = 0; updates.length === 0 && tries < 200; tries++) await Bun.sleep(10);
    expect(updates).toHaveLength(1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const alive = () => {
      try {
        process.kill(Number(readFileSync(pid, "utf8")), 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let tries = 0; alive() && tries < 200; tries++) await Bun.sleep(10);
    expect(alive()).toBe(false);
  });
});
