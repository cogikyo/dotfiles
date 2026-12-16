declare global {
  var pendingReceipts: Map<string, (retry: boolean) => void> | undefined;
}

const pending = (globalThis.pendingReceipts ??= new Map());

export function nextSweep(sessionID: string, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const finish = (retry: boolean) => {
      signal.removeEventListener("abort", abort);
      if (pending.get(sessionID) === finish) pending.delete(sessionID);
      resolve(retry);
    };
    const abort = () => finish(false);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    cancel(sessionID);
    pending.set(sessionID, finish);
  });
}

export function sweep() {
  for (const finish of pending.values()) finish(true);
}

export function cancel(sessionID: string) {
  pending.get(sessionID)?.(false);
}
