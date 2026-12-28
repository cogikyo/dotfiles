declare global {
  var sessionWrites: Map<string | symbol, Promise<unknown>> | undefined;
  var sessionAdmits: Set<string> | undefined;
}

const admits = (globalThis.sessionAdmits ??= new Set());

function queue<K>(queues: Map<K, Promise<unknown>>) {
  return <T>(key: K, work: () => Promise<T>) => {
    const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => queues.get(key) === tail && queues.delete(key));
    return run;
  };
}

export const serial = queue<string | symbol>((globalThis.sessionWrites ??= new Map()));

export function writes(name: string) {
  const host = globalThis as typeof globalThis & { [key: symbol]: Map<string, Promise<unknown>> | undefined };
  return queue<string>((host[Symbol.for(name)] ??= new Map()));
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

export const graph = Symbol.for("opencode.park.graph");

export function parkWrite<T>(sessionID: string, wake: { kind: string } | undefined, work: () => Promise<T>) {
  return serial(sessionID, () => (wake?.kind === "blocked" ? serial(graph, work) : work()));
}
