declare global {
  var sessionWrites: Map<string, Promise<unknown>> | undefined;
}

const queues = (globalThis.sessionWrites ??= new Map());

export function serial<T>(sessionID: string, work: () => Promise<T>) {
  const run = (queues.get(sessionID) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => undefined);
  queues.set(sessionID, tail);
  void tail.then(() => queues.get(sessionID) === tail && queues.delete(sessionID));
  return run;
}
