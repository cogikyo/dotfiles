import { writeFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const { ms, timeout }: { ms: number; timeout: string } = workerData;
setTimeout(() => {
  try {
    writeFileSync(2, `opencode-db: timed out after ${timeout}; output is incomplete\n`);
  } finally {
    process.kill(process.pid, "SIGKILL");
  }
}, ms);
parentPort?.postMessage("armed", []);
