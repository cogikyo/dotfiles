import { Plugin } from "@opencode/plugin/effect";
import { Deferred, Effect, Stream } from "effect";

type Shell = { step: string; settled: Deferred.Deferred<void> };

export default Plugin.define({
  id: "step",
  effect: Effect.fn(function* (ctx) {
    const shells = new Map<string, Shell>();
    // Not `execute.after`: a call that a later hook refuses never reaches it.
    yield* ctx.event.subscribe({ types: ["session.tool.success", "session.tool.failed"] }).pipe(
      Stream.runForEach(({ data }) => {
        const shell = shells.get(data.id);
        shells.delete(data.id);
        return shell ? Deferred.succeed(shell.settled, undefined) : Effect.void;
      }),
      Effect.tapCause(Effect.logError),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* ctx.tool.hook("execute.before", (event) => {
      // Code Mode orders its own calls, and they settle without an event.
      if ("codemode" in event && event.codemode) return Effect.void;
      if (event.tool === "shell")
        return Effect.sync(() => {
          shells.set(event.id, { step: event.messageID, settled: Deferred.makeUnsafe() });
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
