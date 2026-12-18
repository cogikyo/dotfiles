import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Cause, Effect } from "effect";
import { api as artifact } from "../artifact/rpc.ts";
import { api as drive } from "../drive/rpc.ts";
import { api as lanes } from "../lanes/rpc.ts";
import type { State } from "../sessions/tags.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { delivery, type Plan } from "./delivery.ts";
import { type Choice, closes, type Input } from "./offer.ts";
import { cleanup, forget } from "./resources.ts";
import { ineligible, members, valid } from "./state.ts";

export type Offer = {
  context: Tool.Context;
  input: Input;
  busy: number;
  binding?: string;
  tree: ReturnType<typeof members>;
  plan: Plan;
};

export const binding = (ctx: Plugin.Context, sessionID: string) =>
  ctx
    .rpc(artifact)
    .bindings({ roots: [sessionID] })
    .pipe(Effect.map((names) => names[sessionID]));

type Run = {
  ctx: Plugin.Context;
  file: string;
  offer: Offer;
  cleanupFlags?: Input["flags"];
  current: () => boolean;
};

const retire = Effect.fn("done.retire")(function* ({ ctx, file, offer, current }: Run, report: string[]) {
  const { sessionID } = offer.context;
  if (!offer.tree.some((child) => child.parent === sessionID && child.lane && !child.closed)) return;
  const { flow } = yield* ctx.rpc(workflow).state({ sessionID });
  const candidates = members(file, sessionID).filter(
    (child) =>
      child.parent === sessionID &&
      typeof child.lane === "string" &&
      !child.closed &&
      !child.active &&
      child.outcome === "succeeded" &&
      (!flow?.links[child.id] || flow.marks[flow.links[child.id]] === "done") &&
      offer.tree.some(
        (old) => old.id === child.id && old.lane === child.lane && old.busy === child.busy && !old.active,
      ),
  );
  if (!candidates.length || !current()) return;
  const results = yield* ctx.rpc(lanes).close({ sessionID, lanes: candidates.map(({ id }) => id) });
  report.push(`Closed ${results.filter((result) => !result.skipped).length} lanes.`);
  for (const result of results) if (result.skipped) report.push(`Kept ${result.lane}: ${result.skipped}.`);
});

const ready = Effect.fn("done.ready")(function* ({ ctx, file, offer, cleanupFlags }: Run, cleaned: boolean) {
  const { sessionID } = offer.context;
  const session = yield* ctx.session.get({ sessionID });
  if (ineligible(session)) return "session status changed.";
  return yield* delivery({ ctx, file, session, confirmed: !!cleanupFlags }, offer.plan, cleaned).pipe(
    Effect.match({ onFailure: (error) => error.message, onSuccess: () => undefined }),
  );
});

const close = Effect.fn("done.close")(function* (run: Run, state: State, report: string[]) {
  const { ctx, file, offer, current } = run;
  const { context, input } = offer;
  const { sessionID } = context;
  const tools = yield* ctx.tool.list();
  const retag = tools.find((tool) => tool.id === "opencode_session_tag");
  if (!retag) return "Not closed: session_tag is unavailable.";
  const blocked = yield* ready(run, false);
  if (blocked) return `Not closed: ${blocked}`;
  if (!current()) return;
  const { candidates } = offer.plan;
  if (candidates.length) {
    const result = yield* cleanup(ctx, file, sessionID, { candidates, current });
    report.push(...result.report);
    if (result.blocked) return `Not closed: ${result.blocked}`;
    const changed = yield* ready(run, true);
    if (changed) return `Not closed: ${changed}`;
  }
  if (members(file, sessionID).some((member) => member.active)) return "Not closed: work or input is pending.";
  if (!current()) return;
  const add = run.cleanupFlags ? [...new Set([...run.cleanupFlags, ...input.flags])] : input.flags;
  yield* retag.execute({ state, add }, context);
  report.unshift(`Tagged ${state}.`);
  for (const tree of offer.plan.retained)
    report.push(`Kept shared checkout ${tree.dir} and local branch ${tree.branch}.`);
  yield* finish(run, report).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      report.push("Check Drive, lanes and artifact binding: post-close housekeeping failed.");
      return Effect.logError("done: housekeeping failed", { sessionID, cause });
    }),
  );
});

const finish = Effect.fn("done.finish")(function* (run: Run, report: string[]) {
  const { ctx, offer, current } = run;
  const { context } = offer;
  const { sessionID } = context;
  if (!current()) return;
  for (const tree of offer.plan.receipts) if (!offer.plan.retained.includes(tree)) yield* forget(ctx, sessionID, tree);
  yield* ctx.rpc(drive).set({ sessionID, on: false });
  report.push("Drive off.");
  if (!current()) return;
  yield* retire(run, report);
  if (!current() || !offer.binding) return;
  const attached = yield* binding(ctx, sessionID);
  if (attached !== offer.binding) {
    report.push("Kept artifact: binding changed.");
    return;
  }
  const detach = (yield* ctx.tool.list()).find((tool) => tool.id === "artifact");
  if (!detach) {
    report.push("Kept artifact: detach is unavailable.");
    return;
  }
  if (!current()) return;
  yield* detach.execute({ detach: true }, context);
  report.push("Detached this session; the artifact stays.");
});

const followup = {
  cleanup:
    "remove this session's own leftovers under the done skill, then call done with recommend closed before this turn ends; it closes without another offer.",
  recheck: "Double-check the original ask. Scout for unfinished work, then offer Done again if ready.",
  retro: "run a live retro under `retro`, then offer Done again.",
};

export const settle = Effect.fn("done.settle")(function* (run: Run, formID: Form.ID, state: Exclude<Choice, "keep">) {
  const { ctx, file, offer } = run;
  const { sessionID, id: callID } = offer.context;
  const current = () => run.current() && valid(file, offer, true);
  if (!current()) return;
  const report: string[] = [];
  let outcome: Choice | "withdrawn" = state;
  if (!closes(state)) report.push(followup[state]);
  else {
    const blocked = yield* close({ ...run, current }, state, report).pipe(
      Effect.interruptible,
      Effect.timeout("15 seconds"),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        return Effect.logError("done: close failed", { sessionID, cause }).pipe(
          Effect.as("Finish failed. Check the session state and remaining cleanup before retrying."),
        );
      }),
    );
    if (blocked) {
      outcome = "withdrawn";
      report.unshift(blocked);
    }
  }
  if (!current()) return;
  yield* ctx.session.synthetic({
    sessionID,
    description: report[0],
    text: report.filter(Boolean).join(" "),
    metadata: { source: "done", state: outcome, formID, callID },
    resume: !closes(state),
  });
});
