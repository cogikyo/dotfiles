import { expect, onTestFinished, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { lookup } from "./lookup.ts";

function children() {
  const started: string[] = [];
  const exit = Promise.withResolvers<number>();
  const finish = () => exit.resolve(0);
  onTestFinished(finish);
  const spawn = (name: string, stdout?: Bun.ReadableSubprocess["stdout"]) => (signal: AbortSignal) => {
    started.push(name);
    return {
      stdout: stdout ?? new Blob().stream(),
      stderr: new Blob().stream(),
      exited: exit.promise,
      get signalCode() {
        return signal.aborted ? ("SIGKILL" as const) : null;
      },
    };
  };
  return { started, spawn, finish };
}

test("a full session leaves room for others and reloads share both limits", async () => {
  const { started, spawn, finish } = children();
  const signal = new AbortController().signal;
  const burst = (id: string, read: typeof lookup) => Array.from({ length: 32 }, () => read(id, signal, spawn(id)));
  const calls = burst("a", lookup);
  const { lookup: again }: typeof import("./lookup.ts") = await import(
    new URL("./lookup.ts?reload", import.meta.url).href
  );
  expect(again).not.toBe(lookup);
  expect(started).toHaveLength(4);
  await rejects(again("a", signal, spawn("extra")), /32.*session.*json_each/);
  calls.push(...burst("b", again), ...burst("c", again), ...burst("d", again));
  await rejects(again("e", signal, spawn("extra")), /128.*server.*json_each/);
  await setImmediate();
  expect(started).toEqual(["a", "a", "a", "a", "b", "b", "b", "b"]);
  finish();
  await Promise.all(calls);
  expect(started).toHaveLength(128);
});

test("an aborted waiter frees its place and never runs, even when the line drains", async () => {
  const { started, spawn, finish } = children();
  const signal = new AbortController().signal;
  const calls = Array.from({ length: 31 }, (_, i) => lookup("a", signal, spawn(String(i))));
  const caller = new AbortController();
  const waiting = lookup("a", caller.signal, spawn("cancelled"));
  caller.abort();
  await rejects(waiting, /sessions query aborted by the caller/);
  calls.push(lookup("a", signal, spawn("31")));
  finish();
  await Promise.all(calls);
  expect(started).toEqual(calls.map((_, i) => String(i)));
});

test("closed or failed pipes and a kill request do not release a slot before exit", async () => {
  const { started, spawn, finish } = children();
  const signal = new AbortController().signal;
  const caller = new AbortController();
  const broken: Bun.ReadableSubprocess["stdout"] = new ReadableStream({
    start: (controller) => controller.error(new Error("pipe failed")),
  });
  const results = Promise.all([
    rejects(lookup("a", caller.signal, spawn("killed")), /sessions query aborted by the caller/),
    rejects(lookup("a", signal, spawn("failed", broken)), /pipe failed/),
    lookup("a", signal, spawn("closed")),
    lookup("a", signal, spawn("closed")),
    lookup("a", signal, spawn("waiting")),
  ]);
  caller.abort();
  await setImmediate();
  expect(started).toEqual(["killed", "failed", "closed", "closed"]);
  finish();
  await results;
  expect(started.at(-1)).toBe("waiting");
});
