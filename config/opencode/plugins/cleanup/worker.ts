import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { landed, type Landing } from "./landed.ts";
import { cleanup, type Job } from "./tool.ts";
import { running } from "./owners.ts";

const port = parentPort;
if (!port) throw new Error("Cleanup needs a live tool call.");
const job: Job | Landing = workerData;
try {
  const result =
    "repo" in job
      ? await landed(job)
      : await cleanup(
          {
            ...job,
            turn: () => running(job),
            selected: async () => {
              const reply = once(port, "message");
              port.postMessage({ check: true });
              return (await reply)[0] ?? undefined;
            },
            signoff: async (left) => {
              const reply = once(port, "message");
              port.postMessage({ left });
              await reply;
            },
          },
          job.input,
        );
  port.postMessage({ result });
} catch (error) {
  port.postMessage({ error: error instanceof Error ? error.message : "Cleanup failed." });
}
