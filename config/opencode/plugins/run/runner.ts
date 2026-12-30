import { connect } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { Schema } from "effect";
import { kept, Phase, root, state } from "./state.ts";

const patience = 20_000;

export const runIt = "Run it";
export const mine = "I'll run it myself";
export const enterIt = "Enter it";

const Result = Schema.Struct({
  index: Schema.Int,
  exit: Schema.Int,
  reason: Schema.Literals(["exited", "stopped", "refused", "lost"]),
  stop_by: Schema.optionalKey(Schema.Literals(["Cullyn", "systemd"])),
  denied: Schema.optionalKey(Schema.Boolean),
  detail: Schema.optionalKey(Schema.String),
  tail: Schema.String,
  cut: Schema.Boolean,
  typed: Schema.Boolean,
  leftover: Schema.optionalKey(Schema.Boolean),
});
export type Result = typeof Result.Type;

const View = Schema.Struct({
  phase: Phase,
  by: Schema.optionalKey(Schema.String),
  waiting: Schema.Boolean,
  hidden: Schema.Boolean,
  ask: Schema.optionalKey(Schema.Struct({ id: Schema.String, expires: Schema.String })),
  writer: Schema.optionalKey(Schema.Literals(["desk", "phone"])),
  result: Schema.optionalKey(Result),
  told: Schema.optionalKey(Schema.Boolean),
});
export type View = typeof View.Type;

// A restarted runner says `lost` because of a file agents can write to, so that alone is no answer from him.
export function starter({ phase, by }: View) {
  if (!by || phase === "offered" || phase === "lost") return;
  return by === "phone" ? "phone" : "tui";
}

const Reply = Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.String) });
const Opened = Schema.Struct({
  mode: Schema.String,
  cwd: Schema.String,
  queued: Schema.Boolean,
  digest: Schema.String,
});

type Spec = {
  readonly run: string;
  readonly session_id: string;
  readonly title: string;
  readonly commands: readonly string[];
  readonly secret?: string;
  readonly reason: string;
  readonly cwd: string;
  readonly expects?: string;
  readonly shell: string;
  readonly path: string;
};

async function cardrun(args: readonly string[], input = "") {
  const bin = path.join(state(), "cogictl/organs/ganglia.lab/bin/cardrun");
  const proc = Bun.spawn([bin, ...args], { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(err.trim() || `cardrun ${args[0]} exited ${code}`);
  return out;
}

export async function open(spec: Spec) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(Opened))(await cardrun(["open"], JSON.stringify(spec)));
}

export const resume = (id: string, now = false) => cardrun(["resume", ...(now ? ["--now"] : []), id]);

async function* lines(id: string, op: string, signal: AbortSignal) {
  const socket = connect(path.join(root(), id, "sock"));
  const stop = () => socket.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
    socket.on("error", stop);
    socket.write(`${JSON.stringify({ op })}\n`);
    yield* createInterface({ input: socket });
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

export async function* watch(id: string, signal: AbortSignal) {
  for await (const line of lines(id, "watch", signal))
    yield Schema.decodeUnknownSync(Schema.fromJsonString(View))(line);
}

async function look(id: string) {
  for await (const view of watch(id, AbortSignal.timeout(patience))) return view;
  throw new Error("the run's process closed without an answer");
}

export async function call(id: string, op: "window" | "stop" | "withdraw" | "told") {
  for await (const line of lines(id, op, AbortSignal.timeout(patience)))
    return Schema.decodeUnknownSync(Schema.fromJsonString(Reply))(line);
  throw new Error("the run's process closed without an answer");
}

const absent = (error: unknown) =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED");

/** Like call, but first gives a queued run, or one whose process died, a new process. */
export async function reach(id: string, op: "window" | "withdraw") {
  try {
    return await call(id, op);
  } catch (error) {
    if (!absent(error) || !kept(id)) throw error;
  }
  await resume(id, true);
  return call(id, op);
}

/** Takes back a run nobody started, so nothing can start it later. Returns how it stands if someone did. */
export async function withdraw(id: string) {
  if (!kept(id)) return;
  const { ok } = await reach(id, "withdraw");
  if (ok) return;
  const view = await look(id);
  if (view.phase === "offered") throw new Error("the run can't be taken back");
  return view;
}
