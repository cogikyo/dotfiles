import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Plugin } from "@opencode/plugin/effect";
import { Goal } from "@opencode/schema/goal";
import type { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Cause, DateTime, Effect, Option, Schema, Stream } from "effect";
import { held, located, opened } from "../mail/store.ts";
import { barred } from "../sessions/hold.ts";
import type { Child } from "../workflow/progress.ts";
import { parse } from "../workflow/parse.ts";
import { api as workflow } from "../workflow/rpc.ts";
import {
  DECIDER,
  explain,
  formatDecideContext,
  readRepo,
  turnStarters,
  type Field,
  type RepoInfo,
  type WorkflowInfo,
} from "./decide.ts";
import { count, measured } from "./label.ts";
import { Model } from "@opencode/schema/model";
import {
  Fallback,
  format,
  history,
  pick,
  policy,
  restrict,
  routing,
  type Policy,
  type Ref,
  type Resolved,
} from "./pick.ts";
import { api, type Outcome } from "./rpc.ts";
import { admit, type Card, cardOf, checklist } from "./step.ts";

type Status = "running" | "idle" | "error" | "interrupted";
type Input = {
  agent: string;
  description: string;
  prompt: string;
  model?: string;
  fallback?: typeof Fallback.Type;
  sessionID?: Session.ID;
  background?: boolean;
  lane?: string;
  step?: number;
};

const fields = {
  model: Schema.optionalKey(Schema.String).annotate({
    description: `Preferred "providerID/modelID#variant". Required unless resuming or linked to a workflow. Linked seats are fixed by the approved card. See ${routing}.`,
  }),
  fallback: Schema.optionalKey(Fallback).annotate({
    description:
      "Quota fallback model IDs allowed from Ctrl+M, in picker order. Omit for routine work. Pass [] for user pins and councils. Workflow steps always use []. For review, check lanes for all builder models first; only allow independent alternatives. Review defaults to []. Restrictions persist on resume.",
  }),
  lane: Schema.optionalKey(Schema.String).annotate({
    description:
      "Stable name for this subagent conversation. Reusing a lane name continues the same child session; naming a running child steers it.",
  }),
  step: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "The workflow step this child carries out; links the child to that step.",
  }),
};

const inbox = "SELECT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1) AS pending";

const Closed = Schema.Struct({
  lane: Schema.optionalKey(Schema.String),
  by: Schema.Literals(["operator", "agent", "cache", "workflow"]),
  at: Schema.Number,
});
type Closed = typeof Closed.Type;

const laneOf = (session: Session.Info) =>
  typeof session.metadata?.lane === "string" ? session.metadata.lane : undefined;

const closedOf = (session: Session.Info) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Closed)(session.metadata?.closed));

const find = (list: readonly Session.Info[], key: string) =>
  list.find((session) => session.id === key) ?? list.find((session) => laneOf(session) === key);

const compactable = (messages: readonly SessionMessage.Info[]) =>
  messages.some((message) => {
    switch (message.type) {
      case "user":
      case "synthetic":
      case "skill":
      case "location-switched":
        return true;
      case "shell":
        return message.metadata?.background !== true;
      case "assistant":
        return message.content.some((part) => part.type !== "reasoning");
      default:
        return false;
    }
  });

const skip = (key: string, why: string) => Effect.succeed(`skipped ${key}: ${why}`);

const modelOf = ({ model }: { model?: Model.Ref }): Ref | undefined =>
  model && {
    providerID: model.providerID,
    id: model.id,
    variant: model.variant === "default" ? undefined : model.variant,
  };

function logLaunch(info: {
  parentSessionID: string;
  childSessionID: string | undefined;
  agent: string;
  lane: string | undefined;
  step: number | undefined;
  requested: string | undefined;
  resolved: string | undefined;
  existing: Session.Info | undefined;
  prompt: string;
}) {
  return Effect.try(() => {
    const ref = info.resolved ? Model.Ref.parse(info.resolved) : info.existing ? modelOf(info.existing) : undefined;
    return {
      parentSessionID: info.parentSessionID,
      ...(info.childSessionID ? { childSessionID: info.childSessionID } : {}),
      agent: info.agent,
      ...(info.lane ? { lane: info.lane } : {}),
      ...(info.step !== undefined ? { step: info.step } : {}),
      ...(info.requested ? { requested: info.requested } : {}),
      ...(ref ? { model: format(ref), account: ref.providerID } : {}),
      mode: info.existing || info.childSessionID ? "resume" : "new",
      promptLength: info.prompt.length,
      promptHash: createHash("sha256").update(info.prompt).digest("hex").slice(0, 12),
    };
  }).pipe(
    Effect.flatMap((payload) => Effect.logInfo("lanes: launch", payload)),
    Effect.ignore,
  );
}

function ago(time: DateTime.Utc) {
  const minutes = Math.round((Date.now() - DateTime.toEpochMillis(time)) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  return minutes < 1440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

export default Plugin.define({
  id: "lanes",
  effect: (ctx) =>
    Effect.gen(function* () {
      const file = located(ctx.app.channel);
      const live = new Map<string, Status>();
      const creating = new Set<string>();
      const resuming = new Set<string>();

      const status = (session: Session.Info): Status =>
        live.get(session.id) ??
        (session.outcome === "failed" ? "error" : session.outcome === "interrupted" ? "interrupted" : "idle");

      const get = (sessionID: string) =>
        ctx.session.get({ sessionID: sessionID as Session.ID }).pipe(Effect.option, Effect.map(Option.getOrUndefined));

      const keys = Effect.fn("lanes.keys")(function* (prefix: string) {
        const ids: string[] = [];
        let after: string | undefined;
        do {
          const page = yield* ctx.storage.scan({ prefix, after, limit: 1000 });
          ids.push(...page.entries.map((entry) => entry.key.slice(prefix.length)));
          after = page.next;
        } while (after);
        return ids;
      });

      const children = Effect.fn("lanes.children")(function* (parentID: string) {
        const ids = yield* keys(`child/${parentID}/`);
        const sessions = yield* Effect.forEach(ids, get, { concurrency: "unbounded" });
        return sessions.filter((session) => session !== undefined);
      });

      const tag = Effect.fn("lanes.tag")(function* (
        parentID: string,
        childID: string,
        lane: string | undefined,
        fallback: Policy,
      ) {
        yield* ctx.storage.set(`child/${parentID}/${childID}`, true);
        const child = yield* get(childID);
        if (!child) return yield* Effect.die(new Error(`lanes: cannot save routing for ${childID}.`));
        if ((!lane || laneOf(child) === lane) && isDeepStrictEqual(child.metadata?.laneFallback, fallback)) return;
        yield* ctx.session
          .update({
            sessionID: child.id,
            metadata: { ...child.metadata, ...(lane && { lane }), laneFallback: fallback },
          })
          .pipe(Effect.orDie);
      });

      const seal = Effect.fn("lanes.seal")(function* (child: Session.Info, by: Closed["by"]) {
        const lane = laneOf(child);
        const { lane: _, ...metadata } = child.metadata ?? {};
        yield* ctx.session
          .update({
            sessionID: child.id,
            metadata: { ...metadata, closed: { ...(lane ? { lane } : {}), by, at: Date.now() } },
            permissions: [...(child.permissions ?? []), { action: "*", resource: "*", effect: "deny" }],
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new Tool.Error({
                  message: `Closing ${lane ? `lane "${lane}"` : `session ${child.id}`} failed: ${error instanceof Error ? error.message : String(error)}`,
                }),
            ),
          );
      });

      const executing = (child: Session.Info) => status(child) === "running" || held(child.id, file);

      const busy = (parentID: string, child: Session.Info) => {
        const lane = laneOf(child);
        return (
          resuming.has(child.id) || executing(child) || (lane !== undefined && creating.has(`${parentID}/${lane}`))
        );
      };

      const close = Effect.fn("lanes.close")(function* (parentID: string, names: readonly string[], by: Closed["by"]) {
        const list = yield* children(parentID);
        const outcomes: Outcome[] = [];
        const sealed = new Set<string>();
        for (const key of new Set(names.map((name) => name.trim()).filter(Boolean))) {
          const child = find(list, key);
          const closed = child
            ? sealed.has(child.id) || closedOf(child) !== undefined
            : list.some((session) => closedOf(session)?.lane === key);
          if (!child || closed) {
            outcomes.push({ lane: key, skipped: closed ? "already closed" : "missing" });
            continue;
          }
          if (busy(parentID, child)) {
            outcomes.push({ lane: key, skipped: "running" });
            continue;
          }
          yield* seal(child, by);
          sealed.add(child.id);
          outcomes.push({ lane: key });
        }
        return outcomes;
      });

      const size = (child: Session.Info) =>
        ctx.session.context({ sessionID: child.id }).pipe(Effect.map((messages) => measured(messages)?.tokens));

      const queued = (sessionID: string) => {
        try {
          const pending = opened(file, (db) => db.query<{ pending: number }, [string]>(inbox).get(sessionID)?.pending);
          return pending === 0 ? undefined : "pending input";
        } catch {
          return "inbox unreadable";
        }
      };

      const blocked = (parentID: string, child: Session.Info) =>
        closedOf(child) ? "closed" : busy(parentID, child) ? "running" : queued(child.id);

      const shrink = (parentID: string, key: string, child: Session.Info) =>
        Effect.gen(function* () {
          if (!compactable(yield* ctx.session.context({ sessionID: child.id })))
            return `skipped ${key}: nothing to compact`;
          const current = yield* get(child.id);
          const why = current ? blocked(parentID, current) : "missing";
          if (why) return `skipped ${key}: ${why}`;
          const admitted = yield* ctx.session.compact({ sessionID: child.id, delivery: "queue" });
          yield* ctx.session.wait({ sessionID: child.id });
          const marker = (yield* ctx.session.context({ sessionID: child.id })).find(
            (message) => message.id === admitted.id,
          );
          if (marker?.type !== "compaction" || marker.status === "running")
            return `failed ${key}: compaction did not complete`;
          return marker.status === "completed" ? `compacted ${key}` : `failed ${key}: ${marker.error.message}`;
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(`failed ${key}: ${error instanceof Error ? error.message : String(error)}`),
          ),
        );

      const compact = Effect.fn("lanes.compact")(function* (parentID: string, names: readonly string[]) {
        const list = yield* children(parentID);
        const runs: Effect.Effect<string>[] = [];
        const seen = new Set<string>();
        for (const key of names.map((name) => name.trim()).filter(Boolean)) {
          const child = find(list, key);
          const twice = seen.has(key) || (child !== undefined && seen.has(child.id));
          seen.add(key);
          if (child) seen.add(child.id);
          if (twice) {
            runs.push(skip(key, "listed twice"));
            continue;
          }
          if (!child) {
            runs.push(skip(key, list.some((session) => closedOf(session)?.lane === key) ? "closed" : "missing"));
            continue;
          }
          const why = blocked(parentID, child);
          runs.push(why ? skip(key, why) : shrink(parentID, key, child));
        }
        return yield* Effect.all(runs, { concurrency: "unbounded" });
      });

      const retire = (childID: string) =>
        Effect.gen(function* () {
          const key = `retire/${childID}`;
          // Register retirement before reading the child, or a settle event can miss the request and leave it open.
          yield* ctx.storage.set(key, true);
          const child = yield* get(childID);
          const [outcome] = child?.parentID ? yield* close(child.parentID, [child.id], "workflow") : [];
          if (outcome?.skipped !== "running") yield* ctx.storage.remove(key);
        }).pipe(
          Effect.catchCause((cause) => Effect.logError(`lanes: closing ${childID} at workflow end failed`, cause)),
        );

      yield* ctx.event.subscribe().pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type === "session.execution.started") live.set(event.data.sessionID, "running");
            if (event.type === "session.execution.succeeded") live.set(event.data.sessionID, "idle");
            if (event.type === "session.execution.failed") live.set(event.data.sessionID, "error");
            if (event.type === "session.execution.interrupted") live.set(event.data.sessionID, "interrupted");
            const settled =
              event.type === "session.execution.succeeded" ||
              event.type === "session.execution.failed" ||
              event.type === "session.execution.interrupted";
            if (settled && (yield* ctx.storage.get(`retire/${event.data.sessionID}`)) !== undefined)
              yield* retire(event.data.sessionID);
          }),
        ),
        Effect.tapCause(Effect.logError),
        Effect.ignore,
        Effect.forkScoped,
      );

      yield* ctx
        .rpc(workflow)
        .events.subscribe("changed")
        .pipe(
          Stream.runForEach(({ data }) => Effect.forEach(Object.keys(data.ended ?? {}), retire, { discard: true })),
          Effect.tapCause(Effect.logError),
          Effect.ignore,
          Effect.forkScoped,
        );

      yield* keys("retire/").pipe(
        Effect.flatMap((ids) => Effect.forEach(ids, retire, { discard: true })),
        Effect.tapCause(Effect.logError),
        Effect.ignore,
        Effect.forkScoped,
      );

      yield* ctx.rpc
        .register(api, {
          close: ({ sessionID, lanes }) => close(sessionID, lanes, "operator").pipe(Effect.orDie),
        })
        .pipe(Effect.orDie);

      const anchored = (childID: string) =>
        ctx.storage
          .get(`anchor/${childID}`)
          .pipe(Effect.map((value) => (typeof value === "string" ? Model.Ref.parse(value) : undefined)));

      const bound = Effect.fn("lanes.bound")(function* (child: Session.Info) {
        const set = modelOf(child);
        if (set) return set;
        const messages = yield* ctx.session
          .context({ sessionID: child.id })
          .pipe(Effect.orElseSucceed((): readonly SessionMessage.Info[] => []));
        const reply = messages.findLast((message) => message.type === "assistant");
        return reply?.type === "assistant" ? modelOf(reply) : undefined;
      });

      const resolve = Effect.fn("lanes.resolve")(function* (
        input: Input,
        { existing, running }: { existing?: Session.Info; running: boolean },
        card: Card | undefined,
        parentID: string,
      ): Effect.fn.Return<Resolved, Tool.Error> {
        const { data } = yield* ctx.model
          .list({ types: ["chat"] })
          .pipe(Effect.mapError(() => new Tool.Error({ message: "lanes: listing models failed; retry the launch." })));
        const resume = existing && {
          current: yield* bound(existing),
          stored: yield* anchored(existing.id),
          running,
          pinned: existing.metadata?.pinned === true,
        };
        if (card) {
          if (
            (input.model !== undefined && input.model !== card.token) ||
            input.fallback?.length ||
            (existing && !existing.model) ||
            (running && !isDeepStrictEqual(existing?.metadata?.laneFallback, []))
          )
            return yield* new Tool.Error({
              message: `Step ${card.step} requires ${card.token} without fallback. Propose a revision to change seats.`,
            });
          const pinned = yield* Effect.promise(() =>
            pick({ card, model: resume && card.token, resume, fallback: [] }, data),
          );
          if ("error" in pinned)
            return yield* new Tool.Error({
              message: `${pinned.error} Stop and propose a revised workflow before changing the seat.`,
            });
          return pinned;
        }
        const saved = existing?.metadata?.laneFallback;
        const requested =
          existing && existing.agent !== input.agent && input.agent.startsWith("review/")
            ? (input.fallback ?? [])
            : input.fallback;
        const allowed = saved === undefined ? requested : policy(saved, requested);
        const fallback = restrict(file, parentID, input.agent, allowed);
        const picked = yield* Effect.promise(() => pick({ model: input.model, resume, fallback }, data));
        if ("error" in picked) return yield* new Tool.Error({ message: picked.error });
        return picked;
      });

      const active = (child: Session.Info) => executing(child) || !!queued(child.id);

      const checkResume = Effect.fn("lanes.checkResume")(function* (existing: Session.Info, running: boolean) {
        const fresh = yield* get(existing.id);
        if (
          !fresh ||
          fresh.agent !== existing.agent ||
          closedOf(fresh) ||
          active(fresh) !== running ||
          !isDeepStrictEqual(fresh.model, existing.model) ||
          !isDeepStrictEqual(fresh.metadata, existing.metadata) ||
          (!running && fresh.outcome !== existing.outcome)
        )
          return yield* new Tool.Error({ message: `Lane ${existing.id} changed while resuming; check lanes first.` });
      });

      const flowOf = (sessionID: string) =>
        ctx
          .rpc(workflow)
          .state({ sessionID })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logError("lanes: workflow state failed", cause).pipe(Effect.as(undefined)),
            ),
          );

      const top = Effect.fn("lanes.top")(function* (sessionID: string) {
        let session = yield* get(sessionID);
        while (session?.parentID) session = yield* get(session.parentID);
        return session;
      });

      const gate = Effect.fn("lanes.gate")(function* (
        parentID: string,
        { agent, step: n, lane }: Input,
        existing: Session.Info | undefined,
      ) {
        const build = agent.startsWith("build/");
        if (n === undefined && !build && !existing && !lane) return {};
        const state = yield* flowOf(parentID);
        if (!state && (existing || n !== undefined))
          return yield* new Tool.Error({ message: "Cannot verify workflow links. Retry before launching." });
        const flow = state?.flow;
        const linked = existing ? flow?.links[existing.id] : undefined;
        const step = n ?? linked;
        const name = lane?.trim() || (existing && laneOf(existing));
        if (
          step === undefined &&
          name &&
          flow &&
          parse(flow.source).steps.some(({ owner }) => owner.kind === "lane" && owner.lane === name)
        )
          return yield* new Tool.Error({ message: `Lane "${name}" belongs to a workflow. Supply its approved step.` });
        if (step === undefined)
          return build && flow
            ? { nudge: "lanes: a workflow is active; does this work belong on a `step`, or in a new revision?" }
            : {};
        const root = yield* top(parentID);
        if (!root) return yield* new Tool.Error({ message: "Cannot read the root session. Retry before launching." });
        const verdict = admit(state, step, linked === step, barred(file, root));
        if ("error" in verdict) return yield* new Tool.Error({ message: verdict.error });
        const { owner } = verdict.step;
        const card = cardOf(verdict.step);
        if (
          !flow ||
          !card ||
          owner.kind !== "lane" ||
          agent !== `${owner.role}/${owner.scope}` ||
          owner.lane !== name ||
          (existing && (existing.agent !== agent || laneOf(existing) !== name))
        )
          return yield* new Tool.Error({
            message: `Use the approved agent and lane for step ${step}, or propose a revision.`,
          });
        const target = { step, rev: flow.rev, ...(flow.approval && { approval: flow.approval }) };
        return { brief: linked === step ? undefined : checklist(verdict.step), target, card, step, approvedLane: name };
      });

      const capture = <A>(effect: Effect.Effect<A, unknown>, timeoutMS = 3000): Effect.Effect<Field<A>> =>
        effect.pipe(
          Effect.timeoutOption(timeoutMS),
          Effect.map((found): Field<A> =>
            Option.isSome(found)
              ? { ok: true, value: found.value }
              : { ok: false, reason: `timed out after ${timeoutMS / 1000}s` },
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.succeed<Field<A>>({ ok: false, reason: explain(Cause.squash(cause)) }),
          ),
        );

      const decide = Effect.fn("lanes.decide")(function* (sessionID: Session.ID) {
        const goalTask = capture(ctx.rpc(Goal.Definition).get({ sessionID }));
        const workflowTask: Effect.Effect<Field<WorkflowInfo>> = capture(
          Effect.gen(function* () {
            const state = yield* flowOf(sessionID);
            if (!state) return yield* Effect.fail(new Error("workflow state lookup failed"));
            const flow = state.flow;
            if (!flow) return {};
            const entries = yield* Effect.forEach(
              Object.keys(flow.links),
              (id) =>
                get(id).pipe(
                  Effect.flatMap((child) =>
                    Effect.try((): readonly [string, Child] | undefined => {
                      if (!child) return undefined;
                      const running = busy(sessionID, child);
                      if (!running && !child.outcome) return undefined;
                      return [id, { lane: running ? "running" : "idle", name: laneOf(child) }];
                    }),
                  ),
                ),
              { concurrency: "unbounded" },
            );
            return { flow, lanes: Object.fromEntries(entries.filter((entry) => entry !== undefined)) };
          }),
        );
        const repoTask: Effect.Effect<Field<RepoInfo>> = capture(
          Effect.gen(function* () {
            const parent = yield* get(sessionID);
            if (!parent) return yield* Effect.fail(new Error("parent session not found"));
            const result = yield* Effect.promise(() => readRepo(parent.location.directory));
            return result.ok ? result.value : yield* Effect.fail(new Error(result.reason));
          }),
        );
        const startersTask = capture(ctx.session.context({ sessionID }).pipe(Effect.map(turnStarters)));
        const [goal, flow, repo, starters] = yield* Effect.all([goalTask, workflowTask, repoTask, startersTask], {
          concurrency: "unbounded",
        });
        return formatDecideContext({ parentSessionID: sessionID, goal, workflow: flow, repo, starters });
      });

      const run = Effect.fn("lanes.subagent")(function* (
        execute: Tool.Info["execute"],
        raw: Input,
        context: Tool.Context,
      ) {
        const { lane: named, step: _step, fallback: _, ...input } = raw;
        const lane = named?.trim() || undefined;
        const key = `${context.sessionID}/${lane}`;
        if (lane && creating.has(key))
          return yield* new Tool.Error({
            message: `Lane "${lane}" is still starting; name it again once it has started.`,
          });
        if (lane) creating.add(key);
        let claimed: string | undefined;

        return yield* Effect.gen(function* () {
          const found = lane ? (yield* children(context.sessionID)).find((child) => laneOf(child) === lane) : undefined;
          if (found && input.sessionID && input.sessionID !== found.id)
            return yield* new Tool.Error({
              message: `Lane "${lane}" is session ${found.id}, not ${input.sessionID}; pass one of lane or sessionID.`,
            });
          const sessionID = input.sessionID ?? found?.id;
          const existing = found ?? (sessionID ? yield* get(sessionID) : undefined);
          if (sessionID && (!existing || existing.parentID !== context.sessionID))
            return yield* new Tool.Error({ message: `Session ${sessionID} is not a child of this session.` });
          const closed = existing && closedOf(existing);
          if (closed)
            return yield* new Tool.Error({
              message: `Session ${existing.id} is ${closed.lane ? `closed lane "${closed.lane}"` : "closed"} and cannot resume; start a fresh lane by name instead.`,
            });
          if (existing) {
            if (resuming.has(existing.id))
              return yield* new Tool.Error({ message: `Lane ${existing.id} is already resuming.` });
            claimed = existing.id;
            resuming.add(claimed);
          }
          const running = existing !== undefined && active(existing);
          if (running && (existing.agent !== input.agent || raw.fallback))
            return yield* new Tool.Error({
              message: "lanes: steer a running lane without changing its agent or fallback.",
            });
          const { brief, target, nudge, card, step, approvedLane } = yield* gate(context.sessionID, raw, existing);
          const {
            model,
            note: picked,
            anchor,
            fallback,
          } = yield* resolve(raw, { existing, running }, card, context.sessionID);
          yield* logLaunch({
            parentSessionID: context.sessionID,
            childSessionID: sessionID,
            agent: input.agent,
            lane,
            step,
            requested: input.model ?? (existing ? undefined : card?.token),
            resolved: model,
            existing,
            prompt: input.prompt,
          });
          const note = [picked, nudge].filter(Boolean).join("\n") || undefined;
          const { model: _model, ...rest } = input;
          const injected = input.agent === DECIDER ? yield* decide(context.sessionID) : undefined;
          const suffix = [brief, injected].filter((part): part is string => Boolean(part));
          const override =
            !existing || existing.agent !== input.agent || !existing.model || format(modelOf(existing)!) !== model;
          if (existing) yield* checkResume(existing, running);
          const call = {
            ...rest,
            ...(suffix.length ? { prompt: [rest.prompt, ...suffix].join("\n\n") } : {}),
            ...(sessionID ? { sessionID } : {}),
            ...(!running && override ? { model } : {}),
          };

          let tagged = false;
          const progress = (update: Tool.Metadata) =>
            Effect.gen(function* () {
              if (!tagged && typeof update.sessionID === "string") {
                tagged = true;
                if (!claimed) {
                  claimed = update.sessionID;
                  resuming.add(claimed);
                }
                if (!running) yield* tag(context.sessionID, update.sessionID, lane, fallback);
                if (anchor) yield* ctx.storage.set(`anchor/${update.sessionID}`, format(anchor));
                if (target) {
                  const child = yield* get(update.sessionID);
                  if (
                    !child ||
                    child.parentID !== context.sessionID ||
                    child.agent !== input.agent ||
                    laneOf(child) !== approvedLane ||
                    closedOf(child) ||
                    !child.model ||
                    format(modelOf(child)!) !== model ||
                    !isDeepStrictEqual(child.metadata?.laneFallback, [])
                  )
                    return yield* Effect.die(
                      new Error("The approved workflow seat could not be verified before launch."),
                    );
                  const { flow } = yield* ctx
                    .rpc(workflow)
                    .link({ sessionID: child.id, ...target })
                    .pipe(Effect.orDie);
                  if (
                    !flow ||
                    flow.approval !== target.approval ||
                    flow.rev !== target.rev ||
                    flow.links[child.id] !== target.step
                  )
                    return yield* Effect.die(new Error("The workflow changed before launch. Check workflow status."));
                }
              }
              yield* context.progress(update);
            });

          const result = yield* execute(call, { ...context, progress }).pipe(
            Effect.catchDefect((error) =>
              target
                ? Effect.fail(new Tool.Error({ message: `Workflow launch stopped: ${explain(error)}` }))
                : Effect.die(error),
            ),
            Effect.mapError((error) =>
              note === undefined
                ? error
                : new Tool.Error({
                    message: `${error.message}\n\n${note}`,
                    error: error.error,
                    metadata: error.metadata,
                  }),
            ),
          );
          return {
            ...result,
            content:
              note === undefined
                ? result.content
                : typeof result.content === "string"
                  ? `${result.content}\n\n${note}`
                  : [...(result.content ?? []), { type: "text" as const, text: note }],
            metadata: { ...result.metadata, ...(lane ? { lane } : {}) },
          };
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (claimed) resuming.delete(claimed);
              if (lane) creating.delete(key);
            }),
          ),
        );
      });

      yield* ctx.tool.transform((editor) => {
        editor.update("subagent", (tool) => {
          const execute = tool.execute;
          const input = tool.input as unknown as Schema.Struct<Schema.Struct.Fields>;
          tool.input = Schema.Struct({
            ...input.fields,
            ...fields,
          });
          tool.execute = (raw, context) => run(execute, raw as Input, context);
        });

        editor.add({
          name: "lanes",
          description:
            "List children with current model and all recorded assistant model IDs (used). Check both before picking an independent reviewer.",
          input: Schema.Struct({}),
          options: { codemode: false },
          execute: (_input, context) =>
            Effect.gen(function* () {
              const list = (yield* children(context.sessionID)).toSorted(
                (a, b) => DateTime.toEpochMillis(b.time.updated) - DateTime.toEpochMillis(a.time.updated),
              );
              if (!list.length) return { content: "No subagent children." };
              const used = Map.groupBy(history(file, context.sessionID), (row) => row.sessionID);
              const sizes = yield* Effect.forEach(
                list,
                (child) => size(child).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
                { concurrency: "unbounded" },
              );
              const rows = list.map((child, at) =>
                [
                  laneOf(child) ?? closedOf(child)?.lane ?? "-",
                  String(child.agent ?? "-"),
                  child.model ? format(child.model) : "-",
                  [...new Set(used.get(child.id)?.map((row) => row.model ?? "?"))].join(", ") || "-",
                  closedOf(child) ? "closed" : status(child),
                  sizes[at] === undefined ? "-" : count(sizes[at]),
                  ago(child.time.updated),
                  child.id,
                ].join(" | "),
              );
              return {
                content: ["lane | agent | model | used | status | tokens | last | sessionID", ...rows].join("\n"),
              };
            }),
        });

        editor.add({
          name: "lanes_compact",
          description:
            "Compact idle subagent children under this session and wait for each summary; running and closed children are skipped. Pass lane names, or session IDs for unnamed children. The child is not prompted afterward; naming the lane again resumes it from the summary.",
          input: Schema.Struct({
            lanes: Schema.Array(Schema.String).annotate({ description: "Lane names or child session IDs to compact." }),
          }),
          options: { codemode: false },
          execute: (input, context) =>
            compact(context.sessionID, input.lanes).pipe(
              Effect.map((lines) => ({ content: lines.join("\n") || "No lane names or session IDs given." })),
            ),
        });

        editor.add({
          name: "lanes_close",
          description:
            "Close subagent children under this session so they cannot resume; running children are skipped. Pass lane names, or session IDs for unnamed children. Naming a closed lane again starts a fresh child.",
          input: Schema.Struct({
            lanes: Schema.Array(Schema.String).annotate({ description: "Lane names or child session IDs to close." }),
          }),
          options: { codemode: false },
          execute: (input, context) =>
            close(context.sessionID, input.lanes, "agent").pipe(
              Effect.map((outcomes) => ({
                content:
                  outcomes
                    .map(({ lane, skipped }) => (skipped ? `skipped ${lane}: ${skipped}` : `closed ${lane}`))
                    .join("\n") || "No lane names or session IDs given.",
              })),
            ),
        });
      });
    }),
});
