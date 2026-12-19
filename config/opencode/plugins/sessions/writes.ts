declare global {
  var sessionWrites: Map<string | symbol, Promise<unknown>> | undefined;
  var sessionAdmits: Set<string> | undefined;
}

const queues = (globalThis.sessionWrites ??= new Map());
const admits = (globalThis.sessionAdmits ??= new Set());

export function serial<T>(sessionID: string | symbol, work: () => Promise<T>) {
  const run = (queues.get(sessionID) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => undefined);
  queues.set(sessionID, tail);
  void tail.then(() => queues.get(sessionID) === tail && queues.delete(sessionID));
  return run;
}

export async function admit<T>(messageID: string, work: () => Promise<T>) {
  admits.add(messageID);
  try {
    return await work();
  } finally {
    admits.delete(messageID);
  }
}

export const admitting = (messageID: string) => admits.has(messageID);

const graph = Symbol.for("opencode.park.graph");

export function parkWrite<T>(sessionID: string, wake: { kind: string } | undefined, work: () => Promise<T>) {
  return serial(sessionID, () => (wake?.kind === "blocked" ? serial(graph, work) : work()));
}
