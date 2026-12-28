import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Plugin } from "@opencode/plugin";
import type { Agent } from "@opencode/schema/agent";
import type { Model } from "@opencode/schema/model";
import type { Session } from "@opencode/schema/session";
import { TokenUsage } from "@opencode/schema/token-usage";
import { Effect, Fiber, Schema } from "effect";
import { api as collab } from "../collab/rpc.ts";
import { assign, configured, followsPin, identify, managed } from "../sessions/choices.ts";
import { missing } from "../sessions/model.ts";
import { admitting, serial } from "../sessions/writes.ts";
import { claudeAccounts } from "./accounts.ts";
import { isLongContextError, LONG_CONTEXT_BETAS } from "./claude-auth/betas.js";
import { config } from "./claude-auth/model-config.js";
import { SYSTEM_IDENTITY, transformBody, transformResponseStream } from "./claude-auth/transforms.js";
import { clearing, type Policy } from "./clearing.ts";
import { Credentials, type Failure } from "./credentials.ts";
import { fingerprinting, type Sections } from "./fingerprint.ts";
import { type Draft, freezing } from "./freeze.ts";
import { sign } from "./headers.ts";
import { keeping } from "./held.ts";
import { cap, capped, cappedUntil, ranked, recordLimit, survey } from "./pool.ts";

const lifetime = { "5m": 5 * 60_000, "1h": 60 * 60_000 };
type Lifetime = keyof typeof lifetime;
const builders = new Set(["build/general", "build/scribe", "build/owner"]);
// Roots and builders idle 5-60 min often enough to earn back the 1h write premium; other children rarely pause.
const lifetimeFor = (top: boolean, agent: string): Lifetime => (top || builders.has(agent) ? "1h" : "5m");
const renewEvery = 5 * 60_000;

type Account = {
  id: string;
  main: boolean;
  loginCommand: string;
  credentials: Credentials;
  excluded: Map<string, Set<string>>;
  sticky: Map<string, string>;
};

type Built = {
  body: string | undefined;
  policy?: Policy;
  sections: Sections | undefined;
  commit: (started: number) => void;
};

type Signed = Built & {
  url: string;
  base: Headers;
  model: string;
  account: Account;
  token: string;
  started: number;
  build: (account: Account) => Built;
};

type Pending = Signed | { failure: Response };

type Turn = { sessionID: Session.ID; model: Model.Ref; kind: string };
type Info = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
const workflowAccount = Schema.is(Schema.Struct({ sessionID: Schema.String, providerID: Schema.String }));
const PINS = Symbol.for("opencode.anthropic.workflowAccounts");
const host = globalThis as typeof globalThis & { [PINS]?: WeakMap<Request, string> };
const pins = (host[PINS] ??= new WeakMap<Request, string>());

async function pinned(ctx: Plugin.Context, sessionID: Session.ID) {
  const child = await ctx.session.get({ sessionID });
  const pin = child.metadata?.workflowAccount;
  if (child.parentID && workflowAccount(pin) && pin.sessionID === sessionID) return pin.providerID;
}

function newRoot(session: Info) {
  if (session.parentID || session.fork || session.metadata?.pinned === true) return false;
  return session.time.busy === undefined && session.time.idle === undefined && TokenUsage.total(session.tokens) === 0;
}

function apiError(status: number, type: string, message: string, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ type: "error", error: { type, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const stopped = (id: string) =>
  apiError(
    429,
    "rate_limit_error",
    `${id} is capped. The user pinned this step to that account. Ask them before switching.`,
    { "x-should-retry": "false" },
  );

async function atCap(id: string, model: string) {
  if (cappedUntil(id) !== undefined) return true;
  return (await survey(model)).some((account) => account.id === id && account.capped.length > 0);
}

async function pinnedResponse(response: Response, id: string, model: string | undefined) {
  if (model === undefined) return response;
  const until = await capped(response, id, model);
  if (until === undefined) return response;
  cap(id, until);
  await response.body?.cancel();
  return stopped(id);
}

async function detectVersion() {
  if (process.env.ANTHROPIC_CLI_VERSION) return Effect.void;
  try {
    const { stdout } = await promisify(execFile)("claude", ["--version"], { timeout: 3000 });
    const version = stdout.trim().split(/\s+/)[0];
    if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`unexpected output ${JSON.stringify(stdout.trim())}`);
    process.env.ANTHROPIC_CLI_VERSION = version;
    return Effect.logInfo("anthropic: ANTHROPIC_CLI_VERSION from claude --version", { version });
  } catch (error) {
    return Effect.logWarning("anthropic: claude --version failed", {
      ccVersion: config.ccVersion,
      error: String(error),
    });
  }
}

function parse(text: string, ttl: Lifetime): Draft {
  const control = { type: "ephemeral", ttl };
  const body = JSON.parse(text, (key, value) => (key === "cache_control" && value ? control : value));
  if (typeof body.system === "string") body.system = [{ type: "text", text: body.system }];
  body.system ??= [];
  if (!body.system.some((entry: { text?: string }) => entry.text?.startsWith(SYSTEM_IDENTITY)))
    body.system.unshift({ type: "text", text: SYSTEM_IDENTITY });
  return body;
}

export default Plugin.define({
  id: "anthropic",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("anthropic: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    log(await detectVersion());

    const clear = clearing(ctx, log);
    const fingerprints = fingerprinting(log);
    const observe = (state: Signed, turn: Turn, response: Response) =>
      fingerprints.watch(state, turn, clear.watch(state, turn.sessionID, response));
    const registry = new Map<string, Account>(
      Object.values(claudeAccounts).map(({ id, main, configDir, loginCommand }) => [
        id,
        {
          id,
          main,
          loginCommand,
          credentials: new Credentials(configDir, log),
          excluded: new Map(),
          sticky: new Map(),
        },
      ]),
    );
    const pending = new WeakMap<Request, Pending>();
    const roots = new Map<string, Promise<boolean>>();

    const root = (sessionID: Session.ID) => {
      let known = roots.get(sessionID);
      if (!known) {
        known = ctx.session.get({ sessionID }).then(
          (session) => !session.parentID,
          (error: unknown) => {
            roots.delete(sessionID);
            log(Effect.logWarning("anthropic: session lookup failed", { sessionID, error: String(error) }));
            return false;
          },
        );
        roots.set(sessionID, known);
      }
      return known;
    };

    const timers = [...registry.values()].map(({ credentials }) => {
      const renewEarly = () =>
        credentials
          .renewEarly()
          .catch((error: unknown) =>
            log(Effect.logWarning("anthropic: early renewal failed", { error: String(error) })),
          );
      void renewEarly();
      return setInterval(() => void renewEarly(), renewEvery);
    });

    const failure = (account: Account, kind: Failure) =>
      kind === "transient"
        ? apiError(429, "rate_limit_error", "Claude token refresh is rate-limited; retry shortly.", {
            "retry-after": "5",
          })
        : apiError(
            401,
            "authentication_error",
            kind === "shell"
              ? `${account.id}: this OpenCode server was started from an agent's shell, where Claude credentials are never read. This says nothing about your login. Quit it and start OpenCode from a normal terminal.`
              : `${account.id}: Claude credentials are unavailable or expired. Run ${account.loginCommand}.`,
          );

    const open = async (model: string, skip: Account | undefined, sessionID: Session.ID) => {
      const top = await root(sessionID);
      return ranked(await survey(model))
        .filter((usage) => usage.id !== skip?.id)
        .map((usage) => registry.get(usage.id)!)
        .filter((account) => account.main || !top);
    };

    const route = async (own: Account, sessionID: Session.ID, model: string) => {
      const top = await root(sessionID);
      const kept = registry.get(own.sticky.get(sessionID) ?? "");
      // A child keeps its failover account after own's cap lifts so its prompt cache stays warm.
      if (!top && kept) {
        const until = cappedUntil(kept.id);
        if (until === undefined) return kept;
        const [next] = await open(model, kept, sessionID);
        if (!next) return kept;
        if (next === own) own.sticky.delete(sessionID);
        else own.sticky.set(sessionID, next.id);
        log(
          Effect.logInfo("anthropic: routed around capped account", {
            from: kept.id,
            to: next.id,
            sessionID,
            until: new Date(until).toISOString(),
          }),
        );
        return next;
      }
      const until = cappedUntil(own.id);
      if (until === undefined) {
        if (top) own.sticky.delete(sessionID);
        return own;
      }
      if (kept && cappedUntil(kept.id) === undefined) return kept;
      const [next] = await open(model, own, sessionID);
      if (!next) return own;
      own.sticky.set(sessionID, next.id);
      log(
        Effect.logInfo("anthropic: routed around capped account", {
          from: own.id,
          to: next.id,
          sessionID,
          until: new Date(until).toISOString(),
        }),
      );
      return next;
    };

    const moves = async (own: Account, sessionID: Session.ID) => own.main && (await root(sessionID));

    const saves = async (own: Account, sessionID: Session.ID) =>
      (await moves(own, sessionID)) ||
      followsPin(ctx, sessionID).catch((error: unknown) => {
        log(Effect.logWarning("anthropic: default lookup failed", { sessionID, error: String(error) }));
        return false;
      });

    const persist = (
      sessionID: Session.ID,
      model: Pick<typeof Model.Ref.Encoded, "id" | "variant">,
      providerID: string,
    ) =>
      assign(ctx, sessionID, { id: model.id, providerID, ...(model.variant && { variant: model.variant }) }).catch(
        (error: unknown) => {
          log(
            Effect.logWarning("anthropic: session model switch failed", {
              sessionID,
              providerID,
              error: String(error),
            }),
          );
        },
      );

    const current = async (turn: Turn, from: Account) => {
      const session = await ctx.session.get({ sessionID: turn.sessionID }).catch(() => undefined);
      if (!session || session.metadata?.pinned === true) return false;
      const { model } = session;
      return (
        !model ||
        (model.providerID === from.id &&
          model.id === turn.model.id &&
          (model.variant ?? "default") === (turn.model.variant ?? "default"))
      );
    };

    const shift = async (own: Account, turn: Turn, model: string) => {
      const [next] = await open(model, own, turn.sessionID);
      if (!next) return undefined;
      const found = await next.credentials.get();
      if (typeof found === "string") {
        log(Effect.logWarning("anthropic: failover account unavailable", { providerID: next.id, failure: found }));
        return undefined;
      }
      log(
        Effect.logInfo("anthropic: trying failover account", { from: own.id, to: next.id, sessionID: turn.sessionID }),
      );
      return { account: next, found };
    };

    const acquire = async (own: Account, turn: Turn, model: string, fixed: boolean) => {
      if (await moves(own, turn.sessionID)) {
        const closed = cappedUntil(own.id) !== undefined;
        const moved = closed ? await shift(own, turn, model) : undefined;
        if (moved) return moved;
        const found = await own.credentials.get();
        if (found !== "transient" || closed) return { account: own, found };
        return (await shift(own, turn, model)) ?? { account: own, found };
      }
      const account = fixed ? own : await route(own, turn.sessionID, model);
      const found = await account.credentials.get();
      if (typeof found !== "string" || account === own) return { account, found };
      log(Effect.logWarning("anthropic: failover account unavailable", { providerID: account.id, failure: found }));
      own.sticky.delete(turn.sessionID);
      return { account: own, found: await own.credentials.get() };
    };

    const initialModel = async ({ agent, metadata, model }: Info) => {
      const preferred = await configured(ctx, agent);
      const selected: typeof Model.Ref.Encoded | null | undefined = model ?? preferred;
      if (!selected) return;
      if (!metadata?.origin && (selected.providerID !== preferred?.providerID || selected.id !== preferred.id)) return;
      return { ...selected, variant: selected.variant === "default" ? undefined : selected.variant };
    };

    const start = async (sessionID: Session.ID) => {
      const session = await ctx.session.get({ sessionID });
      if (!newRoot(session) || managed(ctx, session)) return;
      const base = await initialModel(session);
      if (!base || !registry.get(base.providerID)?.main) return;
      const history = await ctx.session.context({ sessionID });
      if (history.some((message) => message.type === "model-switched")) return;
      const { data } = await ctx.model.list({ types: ["chat"] });
      const listed = data.filter((model) => model.status !== "deprecated");
      const next = (await open(base.id, undefined, sessionID)).find(
        ({ id }) => !missing(listed, { ...base, providerID: id }),
      );
      if (!next || next.id === base.providerID || typeof (await next.credentials.get()) === "string") return;
      if (managed(ctx, session)) return;
      await persist(sessionID, base, next.id);
      log(
        Effect.logInfo("anthropic: new session on ranked account", { from: base.providerID, to: next.id, sessionID }),
      );
    };

    const prompt = (agentID: Agent.ID) =>
      ctx.agent.get({ agentID }).then(
        ({ data }) => data.system,
        (error: unknown) => {
          log(Effect.logWarning("anthropic: agent lookup failed", { agentID, error: String(error) }));
          return undefined;
        },
      );

    let unreachable = false;
    const share = ({ sessionID, agent }: { sessionID: string; agent: string }, files: string[]) => {
      void Promise.resolve()
        .then(() => ctx.rpc(collab).sent({ sessionID, agent, files }))
        .catch((error: unknown) => {
          if (unreachable) return;
          unreachable = true;
          log(Effect.logWarning("anthropic: collab model files not shared", { error: String(error) }));
        });
    };

    const store = keeping(ctx.storage, log);
    const freeze = freezing(log, share, store);

    const composer = async (turn: Turn & { agent: Agent.ID }, draft: Draft | undefined, cache: Lifetime) => {
      const { sessionID, kind, agent } = turn;
      const [top, source] = await Promise.all([
        root(sessionID),
        draft && kind !== "title" ? prompt(agent) : undefined,
        store.load(sessionID),
      ]);
      const policy = draft && top && kind === "primary" ? await clear.policy(sessionID, draft) : undefined;
      return (account: Account): Built => {
        if (!draft) return { body: undefined, sections: undefined, commit: () => {} };
        const staged = freeze(draft, { sessionID, kind, agent, account: account.id, ttl: lifetime[cache], source });
        const shaped = transformBody(JSON.stringify(staged.draft)) as string;
        const body = policy ? clear.inject(shaped, policy) : shaped;
        return {
          body,
          policy,
          sections: fingerprints.capture(kind, staged.draft.system, body),
          commit: staged.commit,
        };
      };
    };

    await ctx.session.hook("prompt", async ({ sessionID, messageID }) => {
      const place = () => start(sessionID);
      await identify(ctx, sessionID)
        .then(() => (admitting(messageID) ? place() : serial(sessionID, place)))
        .catch((error: unknown) => {
          log(Effect.logWarning("anthropic: new session placement failed", { sessionID, error: String(error) }));
        });
    });

    for (const own of registry.values()) {
      await ctx.session.hook(
        "http.request",
        async (event) => {
          if (event.kind === "primary") recordLimit(event.sessionID);
          const request = event.request;
          const base = new Headers(request.headers);
          base.delete("x-api-key");
          const url = new URL(request.url);
          if (url.pathname === "/v1/messages" && !url.searchParams.has("beta")) url.searchParams.set("beta", "true");
          const text = request.body ? await request.clone().text() : undefined;
          const top = await root(event.sessionID);
          const pin = top ? undefined : await pinned(ctx, event.sessionID);
          if (pin && pin !== own.id) {
            event.response = apiError(
              400,
              "invalid_request_error",
              `The user pinned this step to ${pin}. Ask them before switching.`,
            );
            return;
          }
          const cache = lifetimeFor(top, event.agent);
          const draft = text ? parse(text, cache) : undefined;
          const model = draft?.model ?? "unknown";
          if (pin && (await atCap(own.id, model))) {
            event.response = stopped(own.id);
            return;
          }
          const [{ account, found }, build] = await Promise.all([
            acquire(own, event, model, !!pin),
            composer(event, draft, cache),
          ]);
          if (typeof found === "string") {
            event.request = new Request(request, { headers: base });
            pending.set(event.request, { failure: failure(own, found) });
            return;
          }
          const state: Signed = {
            url: url.href,
            base,
            model,
            account,
            token: found.accessToken,
            build,
            ...build(account),
            started: 0,
          };
          event.request = new Request(state.url, {
            method: request.method,
            headers: sign(base, state.token, state.model, account.excluded.get(state.model)),
            body: state.body,
            signal: request.signal,
          });
          pending.set(event.request, state);
          if (pin) pins.set(event.request, model);
          state.started = Date.now();
        },
        { providerID: own.id },
      );

      await ctx.session.hook(
        "http.response",
        async (event) => {
          const state = pending.get(event.request);
          const pinnedModel = pins.get(event.request);
          if (!state) {
            event.response = await pinnedResponse(event.response, own.id, pinnedModel);
            return;
          }
          if ("failure" in state) {
            await event.response.body?.cancel();
            event.response = state.failure;
            return;
          }
          const { sessionID } = event;
          const watch = (account: Account, response: Response) => {
            if (response.status === 429)
              log(
                Effect.logWarning("anthropic: rate limited", {
                  providerID: account.id,
                  sessionID,
                  path: new URL(state.url).pathname,
                  status: response.status,
                  headers: Object.fromEntries(
                    [...response.headers].filter(
                      ([name]) => name === "retry-after" || name.startsWith("anthropic-ratelimit-"),
                    ),
                  ),
                }),
              );
            return response;
          };
          const send = async (target: Signed, token: string) => {
            target.started = Date.now();
            return watch(
              target.account,
              await fetch(target.url, {
                method: "POST",
                headers: sign(target.base, token, target.model, target.account.excluded.get(target.model)),
                body: target.body,
                signal: event.request.signal,
              }),
            );
          };
          const settle = async (target: Signed, token: string, response: Response): Promise<Response | Failure> => {
            const { account } = target;
            if (response.status === 401) {
              await response.body?.cancel();
              const next = await account.credentials.renew(token);
              if (typeof next === "string") return next;
              token = next.accessToken;
              response = await send(target, token);
            }
            if (response.status === 401) {
              await response.body?.cancel();
              return "login";
            }
            for (const beta of LONG_CONTEXT_BETAS) {
              const betas = account.excluded.get(target.model) ?? new Set<string>();
              if (betas.has(beta)) continue;
              if (response.status !== 400 && response.status !== 429) break;
              if (!isLongContextError(await response.clone().text())) break;
              account.excluded.set(target.model, betas.add(beta));
              await response.body?.cancel();
              response = await send(target, token);
            }
            return response;
          };

          const attempt = async (next: Account) => {
            const found = await next.credentials.get();
            if (typeof found === "string") return found;
            const trial: Signed = { ...state, ...state.build(next), account: next, token: found.accessToken };
            const result = await settle(trial, trial.token, await send(trial, trial.token));
            return typeof result === "string" ? result : { trial, result };
          };

          const move = async (from: Account) => {
            for (const next of await open(state.model, from, sessionID)) {
              const tried = await attempt(next);
              if (typeof tried === "string") {
                log(
                  Effect.logWarning("anthropic: failover account unavailable", {
                    providerID: next.id,
                    failure: tried,
                  }),
                );
                continue;
              }
              const { trial, result } = tried;
              const until = await capped(result, next.id, state.model);
              if (until === undefined) {
                if (!(await moves(own, sessionID))) {
                  if (next === own) own.sticky.delete(sessionID);
                  else own.sticky.set(sessionID, next.id);
                }
                Object.assign(state, trial);
                log(Effect.logInfo("anthropic: failover", { from: from.id, to: next.id, sessionID }));
                return result;
              }
              cap(next.id, until);
              await result.body?.cancel();
            }
          };

          const finish = async (response: Response) => {
            if (response.ok) {
              state.commit(state.started);
              const { account } = state;
              if (account !== own && event.kind === "primary" && (await saves(own, sessionID)))
                await serial(sessionID, async () => {
                  if ((await current(event, own)) && !event.request.signal.aborted)
                    await persist(sessionID, event.model, account.id);
                });
            }
            event.response = transformResponseStream(observe(state, event, response));
          };

          const settled = await settle(state, state.token, watch(state.account, event.response));
          if (typeof settled === "string") {
            const moved =
              settled === "transient" && (await moves(own, sessionID)) ? await move(state.account) : undefined;
            if (moved) await finish(moved);
            else event.response = failure(state.account, settled);
            return;
          }

          if (pinnedModel !== undefined) return finish(await pinnedResponse(settled, own.id, pinnedModel));
          let response = settled;
          const until = await capped(response, state.account.id, state.model);
          if (until !== undefined) {
            cap(state.account.id, until);
            const original = new Response(await response.arrayBuffer(), {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
            const moved = await move(state.account);
            if (!moved) {
              if (event.kind === "primary" && !event.request.signal.aborted) recordLimit(sessionID, until);
              log(
                Effect.logWarning("anthropic: every Claude account is capped", {
                  from: state.account.id,
                  sessionID,
                  until: new Date(until).toISOString(),
                }),
              );
            }
            response = moved ?? original;
          }

          await finish(response);
        },
        { providerID: own.id },
      );
    }
    return () => timers.forEach(clearInterval);
  },
});
