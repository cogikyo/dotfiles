import { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Effect, Option, Schema, Stream } from "effect";
import { ladder } from "../compact/limits.ts";
import {
  cite,
  conflicted,
  loosened,
  notice,
  opening,
  outline,
  rewire,
  replacedPins,
  stakeless,
  unfit,
  unsaid,
  waived,
} from "./change.ts";
import { check as seated, consent, invalidate, marker, rebase, taken } from "./consent.ts";
import { discussions } from "../focus/discussion.ts";
import { api as focus } from "../focus/rpc.ts";
import { measured } from "../lanes/label.ts";
import { admit } from "../lanes/step.ts";
import { reconsider } from "../mail/admission.ts";
import { located, opened } from "../mail/store.ts";
import { api as question } from "../question/rpc.ts";
import { agents, barred, halt, halted } from "../sessions/hold.ts";
import { dispatch, status as project } from "../sessions/snooze/ledger.ts";
import { warning } from "../sessions/snooze/terms.ts";
import { serial as exclusive } from "../sessions/writes.ts";
import { offer, preflight, vet } from "./offer.ts";
import { children, type Child } from "./progress.ts";
import { flowKey, involvedAt, reviews, reviewStatus, serial, unsettled } from "./review.ts";
import { routePlan } from "./routing.ts";
import { api, caps, Roots, type State } from "./rpc.ts";
import { resolve, vault } from "./ship.ts";
import {
  completed,
  describe,
  Flow,
  headroom,
  involved,
  link,
  readFlow as decodeFlow,
  ready,
  settled,
  since,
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
      'The whole plan: "<title line>\\n<Draft, Land or Ship> · <summary>\\n1 …". Text in your reply is not read. Call alone (optionally with `ready` and `recommend`) and end the turn. Only the user starts it, on its card or with a clear yes in chat (`yes`).',
  }),
  ready: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "With `propose`: set true after checking that the plan can start. Otherwise Double-check is highlighted first.",
  }),
  recommend: Schema.optionalKey(Schema.Literal("focus")).annotate({
    description:
      "Only with `propose` and `ready: true`. Recommend Lock in when the user wants to steer decisions this run. Omit to recommend the normal start. Both keep the same checks and Go choices.",
  }),
  yes: Schema.optionalKey(Schema.String).annotate({
    description:
      "The user's exact words from their newest message, when they clearly say yes to the last plan you offered. Starts it normally, even if you recommended Focus or its card has closed. Call alone (optionally with `ship`).",
  }),
  ship: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "With `yes`, only when the same message says the change can go live: starts the plan's `go` lines as Go. Without it every push, deploy and post asks. Work repos, force pushes and posts always ask.",
  }),
  change: Schema.optionalKey(Schema.String).annotate({
    description:
      "The whole revised plan. Replaces the running one at once, keeping finished steps and running lanes, and shows the user what changed. A new title or a higher stake needs `propose`. A Go survives only if its step and everything before it are unchanged. A push keeps its Go when only the number of repair rounds a gate allows changes.",
  }),
  said: Schema.optionalKey(Schema.String).annotate({
    description:
      "ID (`msg_…`) of the user's message or card answer that asked for this, sent after the plan started. With `change`, the message whose `yes` started the plan also counts until that turn ends. Goes with `change`, `skip` or `end`. Required for any change in Focus, to lower the stake, to loosen, skip or end without a review, verify, gate or `you` step, to add work outside those checks, and to skip a step of a Focus plan or end one early.",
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
  preflight,
  'For every new workflow, even read-only, pass the whole plan as a string in a lone workflow({propose:"…"}) call and end the turn. Only the user starts it, on its card or in chat. Never substitute `question`, `questions` or `verify/decide`.',
  'When the user clearly says yes in chat to the last plan you offered, start it with workflow({yes:"<their exact words>"}). If they also ask for a change, propose the changed plan instead. Only if they say to run it anyway, start it, then make the change in the same turn with `change` and that message\'s ID as `said`.',
  'To revise the running plan as the work or the user steers it, pass the whole plan in a lone workflow({change:"…"}) call and keep working.',
  "List only pushes, deploys and posts that need the user's yes, each on the step that does it: `push: go <repo path> <remote> <branch>`, `deploy: go <action> <repo path> <environment>`, or `post: <the exact publish post as one line of JSON>`. `ask` instead of `go` asks again later, and posts, work repos and force pushes always start that way. Publish still runs them.",
  "A plan can't carry a `buy:` line. Offer each purchase separately with `publish`.",
  "Progress fields apply in order: done/skip/fail, repair, check, end.",
  "A lane linked to a step may only show status and `check` items on its own step.",
].join(" ");

const NONE =
  "No workflow is stored. Check readiness, then pass the full plan as `propose` in a lone workflow call with `ready: true` if it can start. End the turn for the user to start it.";

const PAUSE =
  "`pause` was removed: workflows don't pause, and /regroup leaves the approved revision running. To hold work, park the session with `session_park`; a resume:false park brings the next step back to Cullyn. Nothing changed.";

const STOPPED = "Cullyn stopped the workflow";

const decodeInput = Schema.decodeUnknownOption(Input, { onExcessProperty: "error" });

function parseInput(input: unknown): { readonly value: Input } | { readonly error: Tool.Error } {
  if (typeof input === "object" && input !== null && "pause" in input)
    return { error: new Tool.Error({ message: PAUSE }) };
  const parsed = decodeInput(input);
  if (Option.isNone(parsed))
    return {
      error: new Tool.Error({
        message:
          'Invalid workflow input. Use `propose` with the whole plan, optionally `ready: true` and `recommend: "focus"`, or `change` with the whole revision and optional `said`.',
      }),
    };
  const { value } = parsed;
  if (value.ready !== undefined && value.propose === undefined)
    return { error: new Tool.Error({ message: "`ready` only applies with `propose`." }) };
  if (value.recommend && !value.ready)
    return { error: new Tool.Error({ message: "`recommend` needs `propose` and `ready: true`." }) };
  if (
    value.propose !== undefined &&
    Object.keys(value).some((name) => !["propose", "ready", "recommend"].includes(name))
  )
    return { error: new Tool.Error({ message: "Call `propose` alone, optionally with `ready` and `recommend`." }) };
  if (value.ship && value.yes === undefined)
    return { error: new Tool.Error({ message: "`ship` only applies with `yes`." }) };
  if (value.yes !== undefined && Object.keys(value).some((name) => name !== "yes" && name !== "ship"))
    return { error: new Tool.Error({ message: "Start with {yes:string} (optional ship:true) alone." }) };
  if (value.withdraw && Object.keys(value).length > 1)
    return { error: new Tool.Error({ message: "Call workflow({ withdraw: true }) alone. Nothing changed." }) };
  if (value.change !== undefined && Object.keys(value).some((name) => name !== "change" && name !== "said"))
    return { error: new Tool.Error({ message: "Change with {change:string} (optional said:string) alone." }) };
  if (value.said !== undefined && !value.change && !value.skip && !value.end)
    return { error: new Tool.Error({ message: "`said` only applies with `change`, `skip` or `end`." }) };
  return { value };
}

function relink(before: Flow, after: Flow, lanes: Readonly<Record<string, Child>>) {
  const changed = new Set(after.diff?.changed.map(({ n }) => n));
  const busy = Object.keys(lanes).filter((child) => lanes[child].lane === "running" && !(child in after.links));
  if (busy.length)
    throw new Error(
      `Not changed. ${busy.map((child) => `${child} is running on step ${before.links[child]}`).join(", ")}. While a lane runs, keep its step's role, scope and lane name, keep its checklist items as they are, and add new ones at the end. Anything else has to wait until the lane returns.`,
    );
  return Object.fromEntries(
    Object.entries(after.links).filter(([child, n]) => lanes[child]?.lane !== "idle" || !changed.has(n)),
  );
}

function relinked(before: Flow | undefined, after: Flow) {
  const lost = Object.entries(before?.links ?? {}).filter(([child]) => !(child in after.links));
  const edited = Object.entries(after.links).filter(
    ([, n]) => !after.marks[n] && after.diff?.changed.some((step) => step.n === n),
  );
  return [
    lost.length &&
      `Unlinked, relaunch with \`step\` for a fresh checklist: ${lost.map(([child, n]) => `${child} (was step ${n})`).join(", ")}`,
    edited.length &&
      `Still linked to a step that changed, or that waits for changed work. Once nothing before it is open, tell the lane what's new: ${edited.map(([child, n]) => `${child} (step ${n})`).join(", ")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

class Stale extends Error {}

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

      const root = async (sessionID: string): Promise<string> => {
        if (!parents.has(sessionID)) parents.set(sessionID, (await session(sessionID)).parentID);
        const parent = parents.get(sessionID);
        return parent ? root(parent) : sessionID;
      };

      const changed = async (top: string, ended?: Flow) => {
        await promise(rpc.events.emit("changed", { root: top, ...(ended && { ended: ended.links }) })).catch(
          (error: unknown) => fail(`publish change for ${top}`, error),
        );
      };
      const records = reviews(ctx, promise, (top, row) => {
        if (!row || !unsettled(row)) reconsider(top);
        return changed(top);
      });
      const readFlow = async (top: string) => {
        const value = await promise(ctx.storage.get(flowKey(top)));
        return value === undefined ? undefined : decodeFlow(value);
      };
      const save = (top: string, flow: Flow | undefined) =>
        flow
          ? promise(ctx.storage.set(flowKey(top), Schema.encodeSync(Flow)(flow)))
          : promise(ctx.storage.remove(flowKey(top)));

      const ships = vault(ctx, promise, file);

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
          await ships.settle(top, after);
          await save(top, after);
          await changed(top, ended);
          return { before, after, ended };
        });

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

      const show = async (top: string, flow: Flow) => {
        const goes = await ships.go(top, flow);
        return [
          status(flow, await lanes(flow)),
          project(file, top).held && `Project snoozing. ${warning}`,
          goes.length && `Go: ${goes.join("; ")}`,
        ]
          .filter(Boolean)
          .join("\n");
      };

      const state = async (sessionID: string): Promise<State> => {
        const top = await root(sessionID);
        const flow = await load(top);
        const held = project(file, top).held;
        return { ...(held && { snoozing: true as const }), ...(flow && { flow, goes: await ships.goes(top, flow) }) };
      };

      const prepare = async (top: string, before: Flow | undefined, after: Flow, summary: string) =>
        [after.diff && describe(after.diff, after.source), relinked(before, after), summary, await room(after, top)]
          .filter(Boolean)
          .join("\n");

      const post = async (
        top: string,
        rev: number,
        { line, body }: ReturnType<typeof notice>,
        text = `Shown to the user as a record of what you just did: ${line}\nThis isn't input from them and approves nothing. Don't reply to it.`,
      ) => {
        const send = async () => {
          const { title } = await session(top);
          await promise(
            ctx.session.synthetic({
              sessionID: Session.ID.make(top),
              id: SessionMessage.ID.create(),
              description: line,
              text,
              metadata: {
                source: "mail",
                kind: "info",
                id: `plan/${rev}`,
                from: top,
                sender: "Workflow",
                to: top,
                recipient: title ?? top,
                subject: line,
                body,
                intake: "workflow",
                automation: { id: "workflow", name: "workflow", run: rev },
              },
              resume: false,
            }),
          );
        };
        return send().catch((error: unknown) => {
          fail(`plan change line for ${top}`, error);
          return `This was done, but its line couldn't be shown (${explain(error)}). Tell the user yourself: ${line}`;
        });
      };

      const permit = (top: string, flow: Flow, needs: Parameters<typeof unsaid>[3], said: string | undefined) => {
        if (said !== undefined) return cite(file, top, flow, said);
        if (needs.focus || needs.reasons.length) throw new Error(unsaid(file, top, flow, needs));
      };

      const focusOf = (top: string) =>
        promise(ctx.rpc(focus).states({ rootIDs: [top] })).then(
          ({ states }) => states[0],
          (error: unknown) => {
            fail(`focus state of ${top}`, error);
            return undefined;
          },
        );

      const involvement = async (top: string) => {
        const status = (await focusOf(top))?.status;
        if (status === "off") return undefined;
        return status === "on" ? "Focus is on" : "Focus state is unavailable, which counts as on";
      };

      const finishing = async (top: string, before: Flow, after: Flow) =>
        involved(before) && !completed(before) && completed(after) ? (await focusOf(top))?.status : undefined;

      const finished = async (top: string, rev: number, was: string | undefined) => {
        if (was !== "on" || (await focusOf(top))?.status !== "off") return undefined;
        const line = "Focus is off, because its plan finished";
        return post(top, rev, { line, body: line });
      };

      const revise = async (top: string, plan: string, said: string | undefined) => {
        let quote: ReturnType<typeof permit>;
        let was: string | undefined;
        const { before, after } = await edit(top, async (flow) => {
          if (!flow) throw new Error(NONE);
          const stuck = stakeless(flow);
          if (stuck) throw new Error(`Not changed. ${stuck}`);
          const source = vet(plan, flow);
          const why = unfit(flow, source);
          if (why) throw new Error(`Not changed. ${why}`);
          if (source === flow.source) throw new Error("Not changed. This is already the running plan.");
          await resolve(source);
          const { after: next, workflow } = offer(flow, source);
          const focused = said === undefined ? await involvement(top) : undefined;
          const needs = { focus: focused, reasons: loosened(flow, next), fixes: rewire(flow, next) };
          quote =
            (said && !replacedPins(flow, next).length && opening(file, top, flow, said)) ||
            permit(top, flow, needs, said);
          const step = conflicted(file, top, flow, next);
          if (step)
            throw new Error(
              `Not changed. Step ${step.n} would check work its own model built. Pick a model that built none of it; if none is left, hold the step.`,
            );
          const seats = workflow.seats.filter(({ n }) => !settled(next, n));
          await promise(seated(ctx, { ...workflow, seats }));
          await routePlan(top, source, flow.source);
          const links = relink(flow, next, await lanes(flow, { strict: true }));
          was = await finishing(top, flow, next);
          const { approval: _, ...rest } = next;
          const revised = { ...rest, links, ...(flow.approval && { approval: flow.approval }) };
          return involved(flow) ? since(revised, involvedAt(file, top, flow)) : revised;
        });
        if (!before || !after) throw new Error(NONE);
        const record = notice(`Plan changed to rev ${after.rev}`, outline(before, after), quote);
        const missed = await post(top, after.rev, record);
        const unposted = await finished(top, after.rev, was);
        const prepared = await prepare(top, before, after, await show(top, after));
        return [`Plan changed to rev ${after.rev}.`, missed, unposted, prepared].filter(Boolean).join("\n");
      };

      const stop = async (top: string, form: string) => {
        const held = () => opened(file, (db) => halted(db, top))?.form === form;
        const interrupt = (sessionID: string) =>
          promise(ctx.session.interrupt({ sessionID: Session.ID.make(sessionID) })).catch((error: unknown) =>
            fail(`interrupt ${sessionID}`, error),
          );
        const { ended } = await exclusive(top, () =>
          edit(top, async (flow) => {
            if (flow ? flow.approval !== form : !held()) throw new Stale();
            if (flow && !held()) {
              const { metadata } = await session(top);
              await promise(
                ctx.session.update({
                  sessionID: Session.ID.make(top),
                  metadata: { ...metadata, ...halt(file, top, form) },
                }),
              );
            }
            if (held()) {
              for (const id of agents(file, top)) await interrupt(id);
              if (held()) await interrupt(top);
            }
            if (!flow) return;
            await discard(top);
            return { end: flow };
          }),
        );
        await promise(ctx.rpc(question).abandon({ root: top, why: STOPPED })).catch((error: unknown) =>
          fail(`close the cards under ${top}`, error),
        );
        if (!ended) return;
        const line = `${STOPPED} at rev ${ended.rev}`;
        await post(
          top,
          ended.rev,
          { line, body: line },
          `${line}. Its agents were interrupted too. Finished work, commits and worktrees stay as they are. Don't restart the plan, relaunch its agents or propose it again unless he asks for it.`,
        );
      };

      const report = async (top: string, sessionID: string) => {
        const { flow, row } = await serial(top, async () => ({
          flow: await verifiedFlow(top),
          row: await records.read(top),
        }));
        const review = reviewStatus(row, marker(file, row));
        if (!flow) return [review, "No workflow is stored."].filter(Boolean).join("\n");
        const own = flow.links[sessionID];
        return [review, await show(top, flow), await room(flow, top), own === undefined ? "" : `Your step: ${own}`]
          .filter(Boolean)
          .join("\n");
      };

      const run = async (input: Input, sessionID: string) => {
        const top = await root(sessionID);
        const child = top !== sessionID;
        const { change, said, done, skip, fail: failed, repair, check, step, end } = input;
        const writes = [change, done, skip, failed, repair, end, input.withdraw].some((field) => field !== undefined);
        if (child && writes)
          throw new Error(
            "Only the root session changes the workflow; a lane may only `check` items on its linked step.",
          );
        if (change !== undefined) return revise(top, change, said);
        if (step !== undefined && check === undefined)
          throw new Error("`step` only selects where `check` ticks items.");
        if (!writes && check === undefined) return report(top, sessionID);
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
        let record: ReturnType<typeof notice> | undefined;
        let was: string | undefined;
        const { before, after, ended } = await edit(top, async (flow) => {
          if (!flow) throw new Error(NONE);
          let next = flow;
          if (updates) {
            const marks: Change = {
              done,
              skip,
              fail: failed,
              repair,
              check: check && { step: target(next), items: check },
            };
            next = update(next, marks);
          }
          const waives = waived(flow, next, skip, end);
          const quote = permit(top, flow, { reasons: waives }, said);
          if (waives.length) record = notice(`Plan rev ${flow.rev}`, waives, quote);
          was = await finishing(top, flow, next);
          return end ? { end: next } : next;
        });
        if (!before) throw new Error(NONE);
        const missed = [record && (await post(top, before.rev, record)), await finished(top, before.rev, was)].filter(
          (line) => typeof line === "string",
        );
        if (ended)
          return [
            `Ended rev ${ended.rev} and deleted the stored workflow; the next approved workflow begins at rev 1.`,
            ...missed,
          ].join("\n");
        const flow = after ?? before;
        const open = new Set(before.rev === flow.rev ? ready(before) : []);
        const fresh = ready(flow).filter((n) => !open.has(n));
        return [...missed, fresh.length > 0 && `Now ready: ${fresh.join(", ")}`, await show(top, flow)]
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
                dispatch(file, top);
                return flow.links[sessionID] === step ? flow : link(flow, sessionID, step);
              });
              return state(sessionID);
            }),
          stop: ({ sessionID, formID }, context) =>
            Effect.tryPromise({ try: () => stop(sessionID, formID), catch: (error) => error }).pipe(
              Effect.as({}),
              Effect.catch((error) =>
                error instanceof Stale
                  ? Effect.fail(context.error("stale", `workflow: ${sessionID} isn't running that plan`, { sessionID }))
                  : Effect.die(error),
              ),
            ),
          match: ({ sessionID, items }) =>
            Effect.promise(() =>
              serial(sessionID, async () => ({
                goes: barred(file, await session(sessionID))
                  ? []
                  : await ships.match(sessionID, await verifiedFlow(sessionID), items),
              })),
            ),
          taken: ({ sessionID, formID }) =>
            Effect.promise(() =>
              serial(sessionID, async () => ({ state: await taken(sessionID, formID, records, ships) })),
            ),
          retire: ({ sessionID, form, items }) =>
            Effect.promise(() =>
              serial(sessionID, async () => {
                await ships.retire(sessionID, await verifiedFlow(sessionID), form, items);
                await changed(sessionID);
                return {};
              }),
            ),
          spend: ({ sessionID, go, item, by }) =>
            Effect.promise(() =>
              serial(sessionID, async () => {
                if (barred(file, await session(sessionID)))
                  return {
                    refused:
                      "This session is on hold, so the plan can't approve this. Offer it again for Cullyn to approve.",
                  };
                const refused = await ships.spend(sessionID, await verifiedFlow(sessionID), go, item, by);
                await changed(sessionID);
                return refused ? { refused } : {};
              }),
            ),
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
        })
        .pipe(Effect.orDie);

      const scan = async (prefix: string, after?: string): Promise<{ key: string; value: unknown }[]> => {
        const page = await promise(ctx.storage.scan({ prefix, after, limit: 1000 }));
        return page.next ? [...page.entries, ...(await scan(prefix, page.next))] : [...page.entries];
      };
      const { activate, propose, accept, withdraw, discard, verifiedFlow } = yield* consent(
        ctx,
        {
          file,
          records,
          ships,
          serial,
          readFlow,
          save,
          scan,
          promise,
          started: (top) => {
            discussions.delete(top);
            return changed(top);
          },
        },
        {
          prepare: async (top, before, after) => prepare(top, before, after, status(after, await lanes(after))),
          format: (after, prepared) => [`Approved. Started rev ${after.rev}.`, prepared].filter(Boolean).join("\n"),
        },
      );

      const rpc = yield* register;
      yield* activate;

      yield* ctx.session.hook("experimental.step", ({ sessionID }) =>
        Effect.gen(function* () {
          if (!opened(file, (db) => halted(db, sessionID))) return;
          yield* ctx.session.interrupt({ sessionID });
          return yield* Effect.never;
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logError("workflow: stop check failed", cause),
          ),
        ),
      );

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
            if (value.propose !== undefined) return propose(context, { ...value, propose: value.propose });
            if (value.yes !== undefined) return accept(context, { yes: value.yes, ...(value.ship && { ship: true }) });
            return Effect.tryPromise({
              try: async () => ({ content: await run(value, context.sessionID) }),
              catch: (error) => new Tool.Error({ message: explain(error) }),
            });
          },
        }),
      );

      const forget = async (sessionID: string) => {
        parents.delete(sessionID);
        invalidate(sessionID, "gone");
        await serial(sessionID, async () => {
          await ships.remove(sessionID);
          await save(sessionID, undefined);
          await records.remove(sessionID);
        });
        for (const entry of await scan(flowKey(""))) {
          const flow = Option.getOrUndefined(Schema.decodeUnknownOption(Flow)(entry.value));
          if (!flow || !(sessionID in flow.links)) continue;
          await edit(entry.key.slice(flowKey("").length), (current) => current && unlink(current, sessionID));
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
