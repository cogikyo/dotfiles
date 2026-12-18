import type { Tool } from "@opencode/schema/tool";
import { Deferred, Effect, Schema, Semaphore } from "effect";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { candidate } from "../publish/offer.ts";
import { home } from "./paths.ts";
import type { Landing } from "./policy.ts";

type Candidate = NonNullable<ReturnType<typeof candidate>>;
type Call = Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">;
type Approval = {
  sessionID: string;
  local: Candidate;
  command: string;
  done: Deferred.Deferred<void>;
  call?: string;
};
type State = { turn: Semaphore.Semaphore; known: Map<string, Candidate>; approval?: Approval };

const RELEASE = Symbol.for("opencode.publish.plugins");
const host = globalThis as typeof globalThis & { [RELEASE]?: State };
const state: State = (host[RELEASE] ??= { turn: Semaphore.makeUnsafe(1), known: new Map() });
export const turn = state.turn;
export const candidates = state.known;

const root = path.join(home, "dotfiles");
const direct = Schema.is(
  Schema.Struct({
    agent: Schema.Literal("collab"),
    input: Schema.Struct({ workdir: Schema.Literal(root), background: Schema.optionalKey(Schema.Literal(false)) }),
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

async function git(signal: AbortSignal, ...args: string[]) {
  const { stdout, stderr } = await run("git", args, { cwd: root, signal, timeout: 3000, env });
  if (stderr) throw new Error("Git reported a warning");
  return stdout;
}

export function stale({ base, branch, tip }: Candidate) {
  return Effect.tryPromise(async (signal) => {
    const source = `refs/heads/${branch}`;
    const output = await git(
      signal,
      "rev-parse",
      "--show-toplevel",
      "--absolute-git-dir",
      "HEAD",
      source,
      "--symbolic-full-name",
      "HEAD",
      source,
    );
    const [dir, admin, current, topic, ref, name] = output.split("\n");
    if (dir !== root || admin !== path.join(root, ".git") || ref !== "refs/heads/master")
      return "The main dotfiles checkout is not on master.";
    if (current !== base) return "The dotfiles master base moved.";
    if (name !== source || topic !== tip) return `The ${branch} tip moved.`;
  }).pipe(Effect.orElseSucceed(() => "Cannot verify the local dotfiles refs."));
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

const key = ({ messageID, id }: Call) => `${messageID} ${id}`;

export function finished(call: Call) {
  const { approval } = state;
  if (approval?.sessionID === call.sessionID && approval.call === key(call))
    Deferred.doneUnsafe(approval.done, Effect.void);
}

export function withdraw(sessionID: string) {
  const { approval } = state;
  if (approval?.sessionID === sessionID) Deferred.doneUnsafe(approval.done, Effect.void);
}

export function approve(sessionID: string, formID: string, local: Candidate) {
  const { branch, base, tip, index } = local;
  const command = [
    `test "$(git symbolic-ref HEAD)" = refs/heads/master`,
    `test "$(git rev-parse HEAD)" = ${base}`,
    `test "$(git rev-parse refs/heads/${branch})" = ${tip}`,
    `git -c opencode.publish=${formID} merge --ff-only ${tip}`,
  ].join(" && ");
  const done = Deferred.makeUnsafe<void>();
  const approval: Approval = { sessionID, local, command, done };
  state.approval = approval;
  return {
    index,
    step: `Land once in this execution. Use this exact foreground shell command alone with workdir ${root}: \`${command}\`. Never repeat it, even on failure. Verify master afterward.`,
    wait: Deferred.await(done),
    close() {
      if (state.approval === approval) state.approval = undefined;
      return !approval.call;
    },
  };
}

const tracked = Effect.fn("guard.tracked")(function* (sessionID: string, merges: Landing[]) {
  const { approval } = state;
  const known = approval?.sessionID === sessionID ? approval.local : candidates.get(sessionID);
  if (!known) return false;
  const tips = new Set(merges.filter(({ dir }) => dir === root).map(({ tip }) => tip));
  if (!tips.has(known.tip) && !tips.has(known.branch)) return false;
  const ref = tips.has(known.tip) ? known.tip : `refs/heads/${known.branch}`;
  const current = yield* Effect.tryPromise((signal) =>
    git(signal, "rev-parse", ref, "--symbolic-full-name", "HEAD"),
  ).pipe(Effect.orElseSucceed(() => ""));
  return !current || current === `${known.tip}\nrefs/heads/master\n`;
});

export const guard = Effect.fn("guard.landing")(function* (
  call: Call & { input: unknown },
  merges: Landing[],
  command: string,
  remote: boolean,
) {
  if (!merges.some(({ publish }) => publish) && !(yield* tracked(call.sessionID, merges))) return;
  const { approval } = state;
  if (!approval || approval.sessionID !== call.sessionID || remote || approval.command !== command || !direct(call))
    return "Use only the exact local landing command from this session's current Publish approval.";
  const reason = yield* stale(approval.local);
  if (state.approval !== approval || approval.call || Deferred.isDoneUnsafe(approval.done))
    return "This local Publish approval is no longer available. Do not retry the landing.";
  if (reason) {
    withdraw(call.sessionID);
    return `${reason} Do not land. This approval is spent.`;
  }
  approval.call = key(call);
});
