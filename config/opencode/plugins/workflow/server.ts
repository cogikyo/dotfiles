import { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { Tool } from "@opencode/schema/tool";
import { DateTime, Effect, Option, Schema, Stream } from "effect";
import { ladder } from "../compact/limits.ts";
import { activeDrive, clearDriveRevoked, consent, invalidate, marker, rebase, recordDriveRevoked } from "./consent.ts";
import { measured } from "../lanes/label.ts";
import { admit } from "../lanes/step.ts";
import { reconsider } from "../mail/admission.ts";
import { located } from "../mail/store.ts";
import { barred } from "../sessions/hold.ts";
import { children } from "./progress.ts";
import { admitted, reviews, reviewStatus, unsettled } from "./review.ts";
import { api, caps, Roots, type State, type WorkflowDriveState } from "./rpc.ts";
import {
  describe,
  driveGrant,
  Flow,
  headroom,
  link,
  ready,
  revokeDrive,
  status,
  unlink,
  update,
  type Change,
} from "./state.ts";
import { cards, detail, pack, summarize } from "./summary.ts";

const Steps = Schema.Array(Schema.Int);

const Input = Schema.Struct({
  propose: Schema.optionalKey(Schema.String).annotate({
    description:
      'The whole plan, starting with its title line and then its summary line: "<title line>\\n<summary line>\\n1 …". Text in your reply is not read. Call alone (optionally with `ready`) and end the turn. Only the user choosing Run or Drive starts it.',
  }),
  ready: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "With `propose`: set true when relevant checks show the plan is ready to run; omit or set false when uncertain so Double-check is highlighted first.",
  }),
  done: Schema.optionalKey(Steps).annotate({ description: "Step numbers to mark done." }),
  skip: Schema.optionalKey(Steps).annotate({ description: "Step numbers to mark skipped." }),
  fail: Schema.optionalKey(Steps).annotate({ description: "Step numbers to mark failed." }),
  repair: Schema.optionalKey(Steps).annotate({
    description:
      "Step numbers a gate sends back for repair: reopens them and their downstream steps and spends one round of that gate's repair budget.",
  }),
  check: Schema.optionalKey(Steps).annotate({
    description: "1-based checklist item indexes to tick on `step`.",
  }),
  step: Schema.optionalKey(Schema.Int).annotate({
    description: "Step whose items `check` ticks; a linked lane may omit it and ticks its own step.",
  }),
  end: Schema.optionalKey(Schema.Literal(true)).annotate({ description: "Finish the workflow." }),
  withdraw: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "Take back the plan that is waiting for the user, before they answer. Call alone. An approved revision stays active.",
  }),
});
type Input = typeof Input.Type;

const description = [
  "Read or update this session tree's stored workflow, which keeps step state across compaction.",
  "Call with {} to show status.",
  'For every new or revised workflow, even read-only or under Drive, pass the whole plan as a string in a lone workflow({propose:"…"}) call (add ready:true when relevant checks show it is ready; omit when uncertain) and end the turn. Only the user choosing Run or Drive starts it. Never substitute `question`, `questions` or `verify/decide`.',
  "Progress fields apply in order: done/skip/fail, repair, check, end.",
  "A lane linked to a step may only show status and `check` items on its own step.",
].join(" ");

const NONE =
  "No workflow is stored. Pass the whole plan as the `propose` string of a lone workflow call (with ready: true when ready) and end the turn for the user to choose Run or Drive.";

const PAUSE =
  "`pause` was removed: workflows don't pause, and /regroup leaves the approved revision running. To hold work, park the session with `session_park`; a resume:false park brings the next step back to Cullyn. Nothing changed.";

const decodeInput = Schema.decodeUnknownOption(Input, { onExcessProperty: "error" });

function parseInput(input: unknown): { readonly value: Input } | { readonly error: Tool.Error } {
  if (typeof input === "object" && input !== null && "pause" in input)
    return { error: new Tool.Error({ message: PAUSE }) };
  const parsed = decodeInput(input);
  if (Option.isNone(parsed))
    return {
      error: new Tool.Error({
        message:
          "Invalid workflow input. Propose with {propose:string} holding the whole plan (optional ready:boolean); no start.",
      }),
    };
  const { value } = parsed;
  if (value.ready !== undefined && value.propose === undefined)
    return { error: new Tool.Error({ message: "`ready` only applies with `propose`." }) };
  if (value.propose !== undefined && Object.keys(value).some((name) => name !== "propose" && name !== "ready"))
    return { error: new Tool.Error({ message: "Propose with {propose:string} (optional ready:boolean) alone." }) };
  if (value.withdraw && Object.keys(value).length > 1)
    return { error: new Tool.Error({ message: "Call workflow({ withdraw: true }) alone. Nothing changed." }) };
  return { value };
}

const QUEUES = Symbol.for("opencode.workflow.queues");

function shared() {
  const host = globalThis as typeof globalThis & { [QUEUES]?: Map<string, Promise<unknown>> };
  return (host[QUEUES] ??= new Map());
}

function unlinked(before: Flow | undefined, after: Flow) {
  const lost = Object.entries(before?.links ?? {}).filter(([child]) => !(child in after.links));
  if (!lost.length) return undefined;
  return `Unlinked, relaunch with \`step\` for a fresh checklist: ${lost.map(([child, n]) => `${child} (was step ${n})`).join(", ")}`;
}

function key(root: string) {
  return `flow/${root}`;
}

function explain(error: unknown) {
  return error instanceof Error ? error.message : JSON.stringify(error);
}

export default Plugin.define({
  id: "workflow",
  effect: (ctx) =>
    Effect.gen(function* () {
      const runtime = yield* Effect.context();
      const promise = Effect.runPromiseWith(runtime);
      const log = Effect.runForkWith(runtime);
      const file = located(ctx.app.channel);
      const session = (id: string) => promise(ctx.session.get({ sessionID: Session.ID.make(id) }));
      const fail = (what: string, error: unknown) =>
        log(Effect.logError(`workflow: ${what} failed`, { error: explain(error) }));

      const parents = new Map<string, string | undefined>();
      const queues = shared();

      const root = async (sessionID: string): Promise<string> => {
        if (!parents.has(sessionID)) parents.set(sessionID, (await session(sessionID)).parentID);
        const parent = parents.get(sessionID);
        return parent ? root(parent) : sessionID;
      };

      const changed = async (top: string) => {
        await promise(rpc.events.emit("changed", { root: top })).catch((error: unknown) =>
          fail(`publish change for ${top}`, error),
        );
      };
      const records = reviews(ctx, promise, (top, row) => {
        if (!row || !unsettled(row)) reconsider(top);
        return changed(top);
      });
      const readFlow = async (top: string) => {
        const value = await promise(ctx.storage.get(key(top)));
        return value === undefined ? undefined : Schema.decodeUnknownSync(Flow, { onExcessProperty: "error" })(value);
      };
      const save = (top: string, flow: Flow | undefined) =>
        flow
          ? promise(ctx.storage.set(key(top), Schema.encodeSync(Flow)(flow)))
          : promise(ctx.storage.remove(key(top)));

      const serial = <T>(top: string, work: () => Promise<T>) => {
        const run = (queues.get(top) ?? Promise.resolve()).then(work, work);
        const tail = run.catch(() => undefined);
        queues.set(top, tail);
        void tail.then(() => {
          if (queues.get(top) === tail) queues.delete(top);
        });
        return run;
      };
      const load = (top: string) => serial(top, () => verifiedFlow(top));

      type Next = Flow | { end: Flow } | undefined;
      const edit = (top: string, change: (flow: Flow | undefined) => Next | Promise<Next>) =>
        serial(top, async () => {
          const before = await verifiedFlow(top);
          const next = await change(before);
          const ended = next && "end" in next ? next.end : undefined;
          const after = next && "end" in next ? undefined : next;
          if (after === before) return { before, after, ended };
          await rebase(top, records, after);
          await save(top, after);
          let driveEvent: "on" | "off" | undefined;
          try {
            const hadDrive = activeDrive(file, top, before) !== undefined;
            const hasDrive = activeDrive(file, top, after) !== undefined;
            if (hadDrive !== hasDrive) driveEvent = hasDrive ? "on" : "off";
          } catch (error) {
            fail(`drive change check for ${top}`, error);
          }
          await promise(
            rpc.events.emit("changed", {
              root: top,
              ...(ended ? { ended: ended.links } : {}),
              ...(driveEvent ? { drive: driveEvent } : {}),
            }),
          ).catch((error: unknown) => fail(`publish change for ${top}`, error));
          return { before, after, ended };
        });

      const started = async (top: string, hadDrive: boolean, flow: Flow | undefined) => {
        const hasDrive = activeDrive(file, top, flow) !== undefined;
        await promise(
          rpc.events.emit("changed", {
            root: top,
            ...(hadDrive !== hasDrive && { drive: hasDrive ? "on" : "off" }),
          }),
        ).catch((error: unknown) => fail(`publish change for ${top}`, error));
      };

      const room = async (flow: Flow, top: string) => {
        const [info, messages] = await Promise.all([
          session(top),
          promise(ctx.session.context({ sessionID: Session.ID.make(top) })),
        ]);
        const found = measured(messages);
        const reply = messages.findLast((message) => message.type === "assistant")?.model;
        return headroom(flow, found?.tokens, ladder(info.model ?? reply).target);
      };

      const lanes = (flow: Flow, options?: { strict: boolean }) =>
        children(
          async (id) => {
            const { time, outcome, metadata } = await session(id);
            return {
              time: {
                busy: time.busy && DateTime.toEpochMillis(time.busy),
                idle: time.idle && DateTime.toEpochMillis(time.idle),
              },
              outcome,
              metadata,
            };
          },
          Object.fromEntries(Object.entries(flow.links).filter(([, n]) => !flow.marks[n])),
          options,
        );

      const show = async (flow: Flow) => status(flow, await lanes(flow));

      const state = async (sessionID: string): Promise<State> => {
        const flow = await load(await root(sessionID));
        return flow ? { flow } : {};
      };

      const run = async (input: Input, sessionID: string) => {
        const top = await root(sessionID);
        const child = top !== sessionID;
        const { done, skip, fail: failed, repair, check, step, end } = input;
        const writes = [done, skip, failed, repair, end, input.withdraw].some((field) => field !== undefined);
        if (child && writes)
          throw new Error(
            "Only the root session changes the workflow; a lane may only `check` items on its linked step.",
          );
        if (step !== undefined && check === undefined)
          throw new Error("`step` only selects where `check` ticks items.");
        if (!writes && check === undefined) {
          const { flow, row } = await serial(top, async () => ({
            flow: await verifiedFlow(top),
            row: await records.read(top),
          }));
          const review = reviewStatus(row, marker(file, row));
          if (!flow) return [review, "No workflow is stored."].filter(Boolean).join("\n");
          const own = child ? flow.links[sessionID] : undefined;
          return [review, await show(flow), await room(flow, top), own === undefined ? "" : `Your step: ${own}`]
            .filter(Boolean)
            .join("\n");
        }
        if (input.withdraw) {
          if (!(await withdraw(top))) throw new Error("No plan is waiting for the user. Nothing changed.");
          const flow = await load(top);
          return `Withdrew the plan that was waiting for the user. ${flow ? `Rev ${flow.rev} is still active.` : "No workflow is stored."}`;
        }
        const updates = [done, skip, failed, repair, check].some((field) => field !== undefined);
        const target = (flow: Flow) => {
          if (!child) {
            if (step === undefined) throw new Error("`check` needs `step`.");
            return step;
          }
          const own = flow.links[sessionID];
          if (own === undefined)
            throw new Error(
              "This session is not linked to a workflow step, so it cannot tick items; report your results back to your parent instead.",
            );
          if (step !== undefined && step !== own)
            throw new Error(`This session is linked to step ${own}; it may only tick items on that step.`);
          return own;
        };
        const { before, after, ended } = await edit(top, (flow) => {
          if (!flow) throw new Error(NONE);
          let next = flow;
          if (updates) {
            const change: Change = {
              done,
              skip,
              fail: failed,
              repair,
              check: check && { step: target(next), items: check },
            };
            next = update(next, change);
          }
          return end ? { end: next } : next;
        });
        if (!after)
          return ended
            ? `Ended rev ${ended.rev} and deleted the stored workflow; the next approved workflow begins at rev 1.`
            : "No workflow is stored.";
        const flow = after;
        const open = new Set(before && before.rev === flow.rev ? ready(before) : []);
        const fresh = ready(flow).filter((n) => !open.has(n));
        return [fresh.length > 0 && `Now ready: ${fresh.join(", ")}`, await show(flow)]
          .filter((line) => typeof line === "string")
          .join("\n");
      };

      const register = ctx.rpc
        .register(api, {
          state: ({ sessionID }) => Effect.promise(() => state(sessionID)),
          link: ({ sessionID, step, rev, approval }) =>
            Effect.promise(async () => {
              const top = await root(sessionID);
              if (top === sessionID) throw new Error("Only a child session links to a workflow step.");
              await edit(top, async (flow) => {
                if (!flow) throw new Error(NONE);
                if (flow.rev !== rev || flow.approval !== approval) throw new Error("Workflow changed before launch.");
                const verdict = admit({ flow }, step, flow.links[sessionID] === step, barred(file, await session(top)));
                if ("error" in verdict) throw new Error(verdict.error);
                return flow.links[sessionID] === step ? flow : link(flow, sessionID, step);
              });
              return state(sessionID);
            }),
          summaries: (input) =>
            Effect.promise(async () => {
              if (!Schema.is(Roots)(input)) throw new Error(`workflow: invalid rootIDs batch (max ${caps.roots})`);
              const found = await Promise.all(
                [...new Set(input.rootIDs)].map(async (top) => {
                  try {
                    const flow = await load(top);
                    return flow ? [summarize(top, flow, await lanes(flow, { strict: true }))] : [];
                  } catch (error) {
                    fail(`summary of ${top}`, error);
                    return [];
                  }
                }),
              );
              return pack(found.flat());
            }),
          reviews: (input) =>
            Effect.promise(async () => {
              if (!Schema.is(Roots)(input)) throw new Error(`workflow: invalid rootIDs batch (max ${caps.roots})`);
              const rows = await Promise.all(
                [...new Set(input.rootIDs)].map(async (top) => {
                  try {
                    return marker(file, await records.read(top));
                  } catch (error) {
                    fail(`review of ${top}`, error);
                    return undefined;
                  }
                }),
              );
              return { reviews: rows.filter((row) => row !== undefined) };
            }),
          parse: ({ texts }) => Effect.sync(() => ({ cards: texts.map(cards) })),
          detail: ({ sessionID }) =>
            Effect.promise(async () => {
              const flow = await load(await root(sessionID));
              const card = flow && detail(flow, await lanes(flow, { strict: true }));
              return card ? { card } : {};
            }),
          drives: (input) =>
            Effect.promise(async () => {
              if (!Schema.is(Roots)(input)) throw new Error(`workflow: invalid rootIDs batch (max ${caps.roots})`);
              const states = await Promise.all(
                [...new Set(input.rootIDs)].map(async (top): Promise<WorkflowDriveState> => {
                  try {
                    const flow = await load(top);
                    if (!flow) return { root: top, status: "off" };
                    const grant = activeDrive(file, top, flow);
                    if (grant)
                      return { root: top, status: "on", at: grant.at, approval: grant.approval, rev: flow.rev };
                    if (
                      flow.drive?.root === top &&
                      flow.drive.approval === flow.approval &&
                      flow.drive.notice &&
                      flow.drive.call &&
                      flow.drive.expired &&
                      admitted(file, top, {
                        notice: flow.drive.notice,
                        approval: flow.drive.approval,
                        call: flow.drive.call,
                      })
                    )
                      return { root: top, status: "off", expired: flow.drive.expired };
                    return { root: top, status: "off" };
                  } catch (error) {
                    fail(`drive state of ${top}`, error);
                    return { root: top, status: "unavailable" };
                  }
                }),
              );
              return { states };
            }),
          revokeDrive: ({ root: top, at }) =>
            Effect.promise(() =>
              serial(top, async () => {
                let revoked = recordDriveRevoked(top, Date.now(), at);
                const flow = await readFlow(top);
                const next = flow && revokeDrive(top, flow, at);
                if (next !== flow) {
                  await save(top, next);
                  revoked = true;
                }
                const row = await records.read(top);
                if (row?.state === "starting" && row.before) {
                  const before = revokeDrive(top, row.before, at);
                  if (before !== row.before) {
                    await records.save({ ...row, before });
                    revoked = true;
                  }
                }
                if (revoked) await changed(top);
                return { revoked };
              }),
            ),
        })
        .pipe(Effect.orDie);

      const scan = async (prefix: string, after?: string): Promise<{ key: string; value: unknown }[]> => {
        const page = await promise(ctx.storage.scan({ prefix, after, limit: 1000 }));
        return page.next ? [...page.entries, ...(await scan(prefix, page.next))] : [...page.entries];
      };
      const { activate, propose, withdraw, verifiedFlow } = yield* consent(
        ctx,
        { file, records, serial, readFlow, save, scan, promise, started },
        {
          prepare: async (top, before, after) =>
            [after.diff && describe(after.diff), unlinked(before, after), await show(after), await room(after, top)]
              .filter(Boolean)
              .join("\n"),
          format: (top, after, { mode, driveRevoked }, prepared) => {
            const lead =
              mode === "drive"
                ? driveGrant(top, after)
                  ? `Drive approved. Started rev ${after.rev}. Temporary Drive is active for this workflow run only; follow the harness drive line for current authority.`
                  : driveRevoked
                    ? `Workflow approved. Started rev ${after.rev} with temporary Drive already turned off; follow the harness drive line.`
                    : `Drive approved. Started rev ${after.rev}.`
                : `Run approved. Started rev ${after.rev}.`;
            return [lead, prepared].filter(Boolean).join("\n");
          },
        },
      );

      const rpc = yield* register;
      yield* activate;

      yield* ctx.tool.hook("execute.before", ({ tool, input }) => {
        if (tool !== "workflow") return Effect.void;
        const checked = parseInput(input);
        return "error" in checked ? checked.error : Effect.void;
      });

      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: "workflow",
          description,
          input: Input,
          options: { codemode: false },
          execute: (input, context) => {
            const checked = parseInput(input);
            if ("error" in checked) return checked.error;
            const { value } = checked;
            if (value.propose !== undefined)
              return propose(
                context,
                value.ready === undefined ? { propose: value.propose } : { propose: value.propose, ready: value.ready },
              );
            return Effect.tryPromise({
              try: async () => ({ content: await run(value, context.sessionID) }),
              catch: (error) => new Tool.Error({ message: explain(error) }),
            });
          },
        }),
      );

      const forget = async (sessionID: string) => {
        parents.delete(sessionID);
        clearDriveRevoked(sessionID);
        invalidate(sessionID, "gone");
        await serial(sessionID, async () => {
          await save(sessionID, undefined);
          await records.remove(sessionID);
        });
        for (const entry of await scan(key(""))) {
          const flow = Option.getOrUndefined(Schema.decodeUnknownOption(Flow)(entry.value));
          if (!flow || !(sessionID in flow.links)) continue;
          await edit(entry.key.slice(key("").length), (current) => current && unlink(current, sessionID));
        }
      };

      yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
        Stream.runForEach(({ data }) =>
          Effect.promise(() =>
            forget(data.sessionID).catch((error: unknown) => {
              fail("clear session state", error);
            }),
          ),
        ),
        Effect.forkScoped,
      );
    }),
});
