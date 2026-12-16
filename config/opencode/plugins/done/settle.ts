import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import type { Tool } from "@opencode/schema/tool";
import { Cause, Effect } from "effect";
import { api as artifact } from "../artifact/rpc.ts";
import { api as drive } from "../drive/rpc.ts";
import { api as lanes } from "../lanes/rpc.ts";
import type { State } from "../sessions/tags.ts";
import { api as workflow } from "../workflow/rpc.ts";
import type { Choice, Input } from "./offer.ts";
import { cleanup } from "./resources.ts";
import { ineligible, members, valid } from "./state.ts";
import type { Checkout } from "./worktree.ts";

export type Offer = {
  context: Tool.Context;
  input: Input;
  busy: number;
  binding?: string;
  tree: ReturnType<typeof members>;
  candidates: Checkout[];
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

const close = Effect.fn("done.close")(function* (run: Run, state: State, report: string[]) {
  const { ctx, file, offer, current } = run;
  const { context, input } = offer;
  const { sessionID } = context;
  const tools = yield* ctx.tool.list();
  const retag = tools.find((tool) => tool.id === "opencode_session_tag");
  if (!retag) return report.push("Not closed: session_tag is unavailable.");
  const session = yield* ctx.session.get({ sessionID });
  if (ineligible(session)) return report.push("Not closed: session status changed.");
  const tree = members(file, sessionID);
  if (tree.some((member) => member.active)) return report.push("Not closed: work or input is pending.");
  if (!current()) return;
  yield* retag.execute({ state, add: input.flags }, context);
  report.push(`Tagged ${state}.`);
  if (!current()) return;
  yield* ctx.rpc(drive).set({ sessionID, on: false });
  report.push("Drive off.");
  if (!current()) return;
  yield* retire(run, report);
  if (!current()) return;
  report.push(...(yield* cleanup(ctx, file, sessionID, { candidates: offer.candidates, current })));
  if (!offer.binding) return;
  const attached = yield* binding(ctx, sessionID);
  if (attached !== offer.binding) return report.push("Kept artifact: binding changed.");
  const detach = tools.find((tool) => tool.id === "artifact");
  if (!detach) return report.push("Kept artifact: detach is unavailable.");
  if (!current()) return;
  yield* detach.execute({ detach: true }, context);
  report.push("Detached this session; the artifact stays.");
});

export const settle = Effect.fn("done.settle")(function* (run: Run, formID: Form.ID, state: Choice) {
  const { ctx, file, offer } = run;
  const { sessionID, id: callID } = offer.context;
  const current = () => run.current() && valid(file, offer.context, offer.busy, true);
  if (!current()) return;
  const report: string[] = [];
  if (state === "keep") report.push("Kept open.");
  else if (state === "recheck")
    report.push("Double-check the original ask. Scout for unfinished work, then offer Done again if ready.");
  else {
    yield* close({ ...run, current }, state, report).pipe(
      Effect.interruptible,
      Effect.timeout("15 seconds"),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        report.unshift("Finish failed. Check the session state and remaining cleanup before retrying.");
        return Effect.logError("done: close failed", { sessionID, cause });
      }),
    );
  }
  if (!current()) return;
  yield* ctx.session.synthetic({
    sessionID,
    description: report[0],
    text: report.filter(Boolean).join(" "),
    metadata: { source: "done", state, formID, callID },
    resume: state === "recheck",
  });
});
