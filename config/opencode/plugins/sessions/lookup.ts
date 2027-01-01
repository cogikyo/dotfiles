import { Effect, Semaphore } from "effect";

type Spawn = (signal: AbortSignal) => Pick<Bun.ReadableSubprocess, "stdout" | "stderr" | "exited" | "signalCode">;

const timeout = 30_000;
const aborted = "sessions query aborted by the caller";
const perSession = 32;
const perServer = 128;
const pool = (running: number) => ({ slots: Semaphore.makeUnsafe(running), accepted: 0 });
type Pool = ReturnType<typeof pool>;
const key = Symbol.for("opencode.sessions.lookups");
const host = globalThis as typeof globalThis & { [key]?: Pool & { sessions: Map<string, Pool> } };
const server = (host[key] ??= { ...pool(8), sessions: new Map<string, Pool>() });

const full = (limit: string) =>
  new Error(
    `sessions query limit reached (${limit}, running or waiting). Use one sql query with WHERE session_id IN (SELECT value FROM json_each(?)) and the IDs as one JSON string in params, or wait for earlier calls to finish.`,
  );

async function run(signal: AbortSignal, spawn: Spawn) {
  const deadline = AbortSignal.timeout(timeout);
  const proc = spawn(AbortSignal.any([signal, deadline]));
  let output;
  try {
    output = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  } finally {
    await proc.exited;
  }
  if (proc.signalCode && deadline.aborted) throw new Error(`sessions query timed out after ${timeout / 1000}s`);
  if (proc.signalCode) throw new Error(`sessions query killed by ${proc.signalCode}`);
  return output;
}

export async function lookup(sessionID: string, signal: AbortSignal, spawn: Spawn) {
  if (signal.aborted) throw new Error(aborted);
  const current = server.sessions.get(sessionID);
  if (current && current.accepted >= perSession) throw full(`${perSession} per session`);
  if (server.accepted >= perServer) throw full(`${perServer} per server`);
  const session = current ?? pool(4);
  server.sessions.set(sessionID, session);
  session.accepted++;
  server.accepted++;
  try {
    const child = Effect.tryPromise({ try: () => run(signal, spawn), catch: (error) => error });
    const work = session.slots.withPermit(server.slots.withPermit(Effect.uninterruptible(child)));
    return await Effect.runPromise(work, { signal });
  } catch (error) {
    if (signal.aborted) throw new Error(aborted, { cause: error });
    throw error;
  } finally {
    server.accepted--;
    if (--session.accepted === 0) server.sessions.delete(sessionID);
  }
}
