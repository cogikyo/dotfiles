import { Plugin } from "@opencode/plugin/effect";
import { Deferred, Effect, Stream } from "effect";

type Shell = { step: string; settled: Deferred.Deferred<void> };

// Loads before `guard` by name, so a read waits before guard looks for its file.
export default Plugin.define({
  id: "await",
  effect: Effect.fn(function* (ctx) {
    const shells = new Map<string, Shell>();
    const settle = (key: string) =>
      Effect.suspend(() => {
        const shell = shells.get(key);
        shells.delete(key);
        return shell ? Deferred.succeed(shell.settled, undefined) : Effect.void;
      });
    // Not `execute.after`: a call that a later hook refuses never reaches it.
    yield* ctx.event.subscribe({ types: ["session.tool.success", "session.tool.failed"] }).pipe(
      Stream.runForEach(({ data }) => settle(`${data.assistantMessageID} ${data.id}`)),
      Effect.tapCause(Effect.logError),
      Effect.ignore,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Effect.addFinalizer(() => Effect.forEach([...shells.keys()], settle, { discard: true }));
    yield* ctx.tool.hook("execute.before", (event) => {
      // Code Mode orders its own calls, and they settle without an event.
      if ("codemode" in event && event.codemode) return Effect.void;
      if (event.tool === "shell")
        return Effect.sync(() => {
          shells.set(`${event.messageID} ${event.id}`, { step: event.messageID, settled: Deferred.makeUnsafe() });
        });
      if (event.tool !== "read") return Effect.void;
      const earlier = [...shells.values()].filter(({ step }) => step === event.messageID);
      return Effect.forEach(earlier, ({ settled }) => Deferred.await(settled), { discard: true }).pipe(
        // A missed event would otherwise hang the step.
        Effect.timeoutOption("2 minutes"),
      );
    });
  }),
});
