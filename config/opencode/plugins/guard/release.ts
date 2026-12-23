import type { Tool } from "@opencode/schema/tool";
import { Deferred, Effect, Exit, Schema, Semaphore } from "effect";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { candidate } from "../publish/offer.ts";
import { home } from "./paths.ts";
import type { Landing } from "./policy.ts";

type Candidate = NonNullable<ReturnType<typeof candidate>>;
type Call = Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">;
type Attempt = { messageID: string; callID: string };
type Result = "success" | "failed" | "unknown";
type Approval = {
  sessionID: string;
  local: Candidate;
  command: string;
  done: Deferred.Deferred<void>;
  active: () => boolean;
  claim: (attempt: Attempt) => Effect.Effect<void>;
  attempt?: Attempt;
  result?: Result;
  shellID?: string;
};
type Legacy = Pick<Approval, "sessionID" | "local" | "done" | "command"> & { call?: string };
type State = { turn: Semaphore.Semaphore; known: Map<string, Candidate>; grant?: Approval; approval?: Legacy };

const RELEASE = Symbol.for("opencode.publish.plugins");
const host = globalThis as typeof globalThis & { [RELEASE]?: State };
const state: State = (host[RELEASE] ??= { turn: Semaphore.makeUnsafe(1), known: new Map() });
export const turn = state.turn;
export const candidates = state.known;

const root = path.join(home, "dotfiles");
const direct = Schema.is(
  Schema.Struct({
    agent: Schema.Literal("collab"),
    codemode: Schema.optionalKey(Schema.Literal(false)),
    input: Schema.Struct({
      workdir: Schema.Literal(root),
      background: Schema.optionalKey(Schema.Literal(false)),
      persistent: Schema.optionalKey(Schema.Literal(false)),
    }),
  }),
);
const run = promisify(execFile);
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
};

export const exec = (signal: AbortSignal, ...args: string[]) =>
  run("git", args, { cwd: root, signal, timeout: 3000, env });

async function git(signal: AbortSignal, ...args: string[]) {
  const { stdout, stderr } = await exec(signal, ...args);
  if (stderr) throw new Error("Git reported a warning");
  return stdout;
}

export function inspect({ base, branch, tip }: Candidate) {
  return Effect.tryPromise(async (signal) => {
    const source = `refs/heads/${branch}`;
    const output = await git(
      signal,
      "rev-parse",
      "--show-toplevel",
      "--absolute-git-dir",
      "HEAD",
      "--symbolic-full-name",
      "HEAD",
    );
    const [dir, admin, current, ref] = output.split("\n");
    if (dir !== root || admin !== path.join(root, ".git") || ref !== "refs/heads/master") return "unknown" as const;
    if (current === tip) return "tip" as const;
    if (current !== base) return "master" as const;
    const topic = await git(signal, "rev-parse", source, "--symbolic-full-name", source);
    return topic === `${tip}\n${source}\n` ? ("same" as const) : ("topic" as const);
  }).pipe(Effect.orElseSucceed(() => "unknown" as const));
}

export function stale(local: Candidate) {
  return inspect(local).pipe(
    Effect.map((refs) => {
      if (refs === "same") return;
      if (refs === "unknown") return "Cannot verify the local dotfiles refs.";
      if (refs === "topic") return `The ${local.branch} tip moved.`;
      return "The dotfiles master base moved.";
    }),
  );
}

export function preflight({ base, tip }: Candidate) {
  return Effect.tryPromise(async (signal) => {
    if ((await git(signal, "merge-base", base, tip)).trim() !== base)
      return "This is not a fast-forward from the stated base.";
    const files = await git(
      signal,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      "-z",
      base,
      tip,
      "--",
      "config/opencode/plugins/",
    );
    if (!files.split("\0").some((file) => /(?<!\.test)\.(?:tsx?|js|sh)$/u.test(file)))
      return "This revision does not change local OpenCode plugin code. Use the ordinary destination instead.";
  }).pipe(Effect.orElseSucceed(() => "Cannot verify this local plugin fast-forward."));
}

export type Completion = Call & { input: unknown } & (
    | { status: "completed"; result: Tool.Result }
    | { status: "error" }
  );

export function status(meta: Tool.Result["metadata"]): Result {
  if (meta?.signal || meta?.timeout || meta?.killed) return "failed";
  if (meta?.status !== "completed" || typeof meta.exit !== "number") return "unknown";
  return meta.exit === 0 ? "success" : "failed";
}

function legacyResult(legacy: Legacy, call: Completion) {
  if (legacy.sessionID !== call.sessionID || legacy.call !== `${call.messageID} ${call.id}`) return;
  if (call.status === "completed" && call.result.metadata?.status === "running") return;
  Deferred.doneUnsafe(legacy.done, Effect.void);
}

function matches(approval: Approval, call: Completion) {
  return (
    approval.sessionID === call.sessionID &&
    approval.attempt?.callID === call.id &&
    approval.attempt.messageID === call.messageID &&
    direct(call) &&
    Schema.is(Schema.Struct({ command: Schema.Literal(approval.command) }))(call.input)
  );
}

export function finished(call: Completion) {
  if (state.approval) legacyResult(state.approval, call);
  const approval = state.grant;
  if (!approval || approval.result || !matches(approval, call)) return;
  const meta = call.status === "completed" ? call.result.metadata : undefined;
  if (meta?.status === "running") {
    if (typeof meta.shellID === "string" && !approval.shellID) {
      approval.shellID = meta.shellID;
      Deferred.doneUnsafe(approval.done, Effect.void);
    }
    return;
  }
  if (approval.shellID) return;
  approval.result = call.status === "error" ? "failed" : status(meta);
  Deferred.doneUnsafe(approval.done, Effect.void);
}

export function withdraw(sessionID: string) {
  const legacy = state.approval;
  if (legacy?.sessionID === sessionID && !legacy.call) Deferred.doneUnsafe(legacy.done, Effect.void);
  const approval = state.grant;
  if (approval?.sessionID === sessionID && !approval.attempt) Deferred.doneUnsafe(approval.done, Effect.void);
}

export function approve(
  sessionID: string,
  formID: string,
  local: Candidate,
  witness: Pick<Approval, "active" | "claim">,
) {
  const { branch, base, tip, index } = local;
  const command = [
    `test "$(git symbolic-ref HEAD)" = refs/heads/master`,
    `test "$(git rev-parse HEAD)" = ${base}`,
    `test "$(git rev-parse refs/heads/${branch})" = ${tip}`,
    `git -c opencode.publish=${formID} merge --ff-only ${tip}`,
  ].join(" && ");
  const done = Deferred.makeUnsafe<void>();
  const approval: Approval = { sessionID, local, command, done, ...witness };
  if (state.grant || state.approval) throw new Error("Local Publish slot already occupied.");
  state.grant = approval;
  return {
    index,
    step: `Land once in this execution. Use this exact foreground shell command alone with workdir ${root}: \`${command}\`. Never repeat it, even on failure. Verify master afterward.`,
    wait: Deferred.await(done),
    approval,
    close: () => {
      if (state.grant === approval) state.grant = undefined;
    },
  };
}

export const tracked = Effect.fn("guard.tracked")(function* (sessionID: string, merges: Landing[]) {
  const approval = state.grant ?? state.approval;
  const known = approval?.sessionID === sessionID ? approval.local : candidates.get(sessionID);
  if (!known) return false;
  if (merges.some(({ tip }) => tip.toLowerCase() === known.tip)) return true;
  for (const { dir, tip } of merges) {
    const revision =
      dir &&
      (yield* Effect.tryPromise((signal) =>
        git(signal, "-C", dir, "rev-parse", "--verify", "--end-of-options", `${tip}^{commit}`),
      ).pipe(Effect.orElseSucceed(() => undefined)));
    if (revision?.trim() === known.tip) return true;
    if (!revision && (tip === known.branch || tip === `refs/heads/${known.branch}`)) return true;
  }
  return false;
});

const claim = Effect.fn("guard.claim")(function* (approval: Approval, call: Call) {
  if (state.grant !== approval || approval.attempt || Deferred.isDoneUnsafe(approval.done))
    return "This local Publish approval is no longer available. Do not retry the landing.";
  approval.attempt = { messageID: call.messageID, callID: call.id };
  const recorded = yield* Effect.exit(approval.claim(approval.attempt));
  if (Exit.isSuccess(recorded) && state.grant === approval && approval.active()) return;
  approval.result = "unknown";
  Deferred.doneUnsafe(approval.done, Effect.void);
  return "The landing attempt could not be confirmed. Do not land or repeat the command.";
}, Effect.uninterruptible);

export const guard = Effect.fn("guard.landing")(function* (
  call: Call & { input: unknown },
  merges: Landing[],
  command: string,
  remote: boolean,
) {
  if (!merges.some(({ publish }) => publish) && !(yield* tracked(call.sessionID, merges))) return;
  const approval = state.grant;
  if (state.approval?.sessionID === call.sessionID) withdraw(call.sessionID);
  if (
    state.approval ||
    !approval ||
    approval.sessionID !== call.sessionID ||
    remote ||
    approval.command !== command ||
    !direct(call)
  )
    return "Use only the exact local landing command from this session's current Publish approval.";
  const reason = yield* stale(approval.local);
  if (state.grant !== approval) return "This local Publish approval is no longer available. Do not retry the landing.";
  if (reason || !approval.active()) {
    withdraw(call.sessionID);
    return `${reason ?? "The landing execution changed."} Do not land. This approval is spent.`;
  }
  return yield* claim(approval, call);
});
