import { Effect, Schema } from "effect";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { formRef, look, type Found } from "./backlog.ts";
import type { Member } from "./idle.ts";
import { Kpis } from "./rpc.ts";
import { readStats } from "./stats.ts";
import { stepsFile } from "./steps.ts";

const url = new URL("./kpis/collect.ts", import.meta.url).href;
const target = path.join(path.dirname(stepsFile), "kpis.db");
const Reply = Schema.Struct({ reply: Kpis, fill: Schema.Boolean });
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));
const filled = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.optional(Schema.String) })),
);
let running = false;

function probe(groups: Member[][], signal: AbortSignal) {
  const check = (member: Member) =>
    Effect.promise(async (): Promise<Found["live"][number]> => {
      await setImmediate();
      signal.throwIfAborted();
      const found = await look(member);
      if (typeof found === "string") return found;
      return { permissions: found.permissions, forms: found.forms.map(formRef) };
    });
  return Effect.runPromise(
    Effect.forEach(groups, (members) => Effect.forEach(members, check, { concurrency: 1 }), { concurrency: 1 }),
    { signal },
  );
}

async function fill(store: string, signal: AbortSignal, file: string) {
  if (running || signal.aborted) return;
  running = true;
  try {
    await readStats(store, signal, {
      name: "KPI history",
      url,
      timeout: 60_000,
      steps: file,
      args: ["fill"],
      decode: filled,
    });
  } finally {
    running = false;
  }
}

export async function readKpis(store: string, signal: AbortSignal, request: AbortSignal, file = target) {
  if (running) throw new Error("KPI collector busy");
  running = true;
  try {
    const { reply, fill: needed } = await readStats<typeof Reply.Type, Member[][]>(
      store,
      AbortSignal.any([signal, request]),
      {
        name: "KPIs",
        url,
        timeout: 25_000,
        steps: file,
        decode,
        probe,
      },
    );
    if (needed)
      void setImmediate()
        .then(() => fill(store, signal, file))
        .catch(() => {
          if (!signal.aborted) console.warn("sessions: KPI history unavailable");
        });
    return reply;
  } finally {
    running = false;
  }
}
