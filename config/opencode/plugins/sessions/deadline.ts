import { writeFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const { ms, message }: { ms: number; message: string } = workerData;
setTimeout(() => {
  try {
    writeFileSync(2, message + "\n");
  } finally {
    process.kill(process.pid, "SIGKILL");
  }
}, ms);
parentPort?.postMessage("armed", []);
