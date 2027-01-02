import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Plugin } from "@opencode/plugin";
import type { Agent } from "@opencode/schema/agent";
import type { Model } from "@opencode/schema/model";
import type { Session } from "@opencode/schema/session";
import { TokenUsage } from "@opencode/schema/token-usage";
import { Effect, Fiber, Schema } from "effect";
import { api as collab } from "../collab/rpc.ts";
import { namesAccount, saved } from "../sessions/choices.ts";
import { assign, configured, identify, observe as intent, routing } from "../sessions/switches.ts";
import { missing } from "../sessions/model.ts";
import { serving } from "../sessions/served.ts";
import { admitting, serial } from "../sessions/writes.ts";
import { isLongContextError, LONG_CONTEXT_BETAS } from "./claude-auth/betas.js";
import { config } from "./claude-auth/model-config.js";
import { SYSTEM_IDENTITY, transformBody, transformResponseStream } from "./claude-auth/transforms.js";
import { clearing, type Policy } from "./clearing.ts";
import { Credentials, type Failure, loginRequired, refreshLimited } from "./credentials.ts";
import { fingerprinting, type Sections } from "./fingerprint.ts";
import { type Draft, freezing } from "./freeze.ts";
import { sign } from "./headers.ts";
import { keeping } from "./held.ts";
import { isOAuthNotAllowed, recordOAuthBlocked } from "./inactive.ts";
import { all, type Availability, cap, capped, ranked, recordLimit, reopens, staleAfter, survey } from "./pool.ts";

const lifetime = { "5m": 5 * 60_000, "1h": 60 * 60_000 };
type Lifetime = keyof typeof lifetime;
const builders = new Set(["build/general", "build/scribe", "build/owner"]);
// Roots and builders idle 5-60 min often enough to earn back the 1h write premium; other children rarely pause.
const lifetimeFor = (top: boolean, agent: string): Lifetime => (top || builders.has(agent) ? "1h" : "5m");
const coordinators = new Map(all.map((account) => [account.configDir, new Credentials(account)]));

type Account = {
  id: string;
  main: boolean;
  configDir: string;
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
  route: Route;
  build: (account: Account) => Built;
};

type Route = { top: boolean; fixed: boolean; tried: Set<Account>; login?: Account; inactive?: Account };

type Turn = { sessionID: Session.ID; model: Model.Ref; kind: string };
type Info = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
const workflowAccount = Schema.is(Schema.Struct({ sessionID: Schema.String, providerID: Schema.String }));
const PINS = Symbol.for("opencode.anthropic.workflowAccounts");
const host = globalThis as typeof globalThis & { [PINS]?: WeakMap<Request, string> };
const pins = (host[PINS] ??= new WeakMap<Request, string>());

function pinned(child: Info) {
  const pin = child.metadata?.workflowAccount;
  if (child.parentID && workflowAccount(pin) && pin.sessionID === child.id) return pin.providerID;
}

function newRoot(session: Info) {
  if (session.parentID || session.fork) return false;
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

const inactiveError = (id: string) =>
  apiError(
    401,
    "authentication_error",
    `${id} is inactive (signed out, OAuth disabled, or duplicate org). Switch accounts or sign in to an active subscription.`,
    { "x-should-retry": "false" },
  );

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
    const { stdout } = await promisify(execFile)("claude", ["--version"], {
      timeout: 3000,
      env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    });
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
    const served = serving(
      {
        session: (sessionID) => ctx.session.get({ sessionID }),
        set: ctx.storage.set,
        remove: ctx.storage.remove,
      },
      log,
    );
    const observe = (state: Signed, turn: Turn & { request: Request }, response: Response) =>
      fingerprints.watch(state, turn, clear.watch(state, turn.sessionID, response), () => {
        if (state.route.top && !turn.request.signal.aborted) served.accept(turn, state.account.id);
      });
    const registry = new Map<string, Account>(
      all.map(({ id, main, configDir, loginCommand }) => [
        id,
        {
          id,
          main,
          configDir,
          loginCommand,
          credentials: coordinators.get(configDir)!,
          excluded: new Map(),
          sticky: new Map(),
        },
      ]),
    );
    const pending = new WeakMap<Request, Signed>();

    const failure = (account: Account, kind: Failure) =>
      kind === "transient"
        ? apiError(429, "rate_limit_error", refreshLimited, {
            "retry-after": "5",
          })
        : apiError(
            401,
            "authentication_error",
            kind === "shell"
              ? `${account.id}: this OpenCode server was started from an agent's shell, where Claude credentials are never read. This says nothing about your login. Quit it and start OpenCode from a normal terminal.`
              : `${account.id}${loginRequired}${account.loginCommand}.`,
          );

    const open = (list: Availability[], top: boolean) =>
      ranked(list, top ? "root" : "child").map(({ id }) => registry.get(id)!);

    const unavailable = (route: Route, account: Account, kind: Failure | "inactive") => {
      if (kind === "login") route.login ??= account;
      if (kind === "inactive") route.inactive ??= account;
      log(
        Effect.logWarning("anthropic: account unavailable", {
          providerID: account.id,
          failure: kind,
          ...(kind === "login" && { loginCommand: account.loginCommand }),
        }),
      );
    };

    const exhausted = (route: Route, own: Account) =>
      route.login
        ? failure(route.login, "login")
        : route.inactive
          ? inactiveError(route.inactive.id)
          : failure(own, "transient");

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

    const defaults = (session: Info) => {
      const choice = saved();
      if (choice === undefined) return;
      const mode = routing(ctx, session);
      if (mode === "plain") return;
      return mode === "collab" ? choice : null;
    };

    const current = async (turn: Turn, from: Account) => {
      const session = await ctx.session.get({ sessionID: turn.sessionID }).catch(() => undefined);
      if (!session) return false;
      const choice = defaults(session);
      if (choice === null) return false;
      if (choice) {
        const target = await intent(ctx, choice, session);
        if (target.source === "pin" || (target.source === "temporary" && namesAccount(target))) return false;
        if (!from.main && !namesAccount(target)) return false;
      } else if (!from.main || session.metadata?.pinned === true) return false;
      const { model } = session;
      return (
        !model ||
        (model.providerID === from.id &&
          model.id === turn.model.id &&
          (model.variant ?? "default") === (turn.model.variant ?? "default"))
      );
    };

    const acquire = async (own: Account, turn: Turn & { request: Request }, model: string, route: Route) => {
      const { sessionID } = turn;
      const list = await survey(model);
      const choices = open(list, route.top);
      if (route.fixed && !choices.includes(own)) {
        const ownState = list.find(({ id }) => id === own.id);
        if (ownState?.inactive) {
          return ownState.inactiveReason === "signed_out" ? failure(own, "login") : inactiveError(own.id);
        }
        return stopped(own.id);
      }
      if (!choices.length) {
        const active = list.filter((account) => !account.inactive);
        if (!active.length) {
          const ownState = list.find(({ id }) => id === own.id);
          const signedOut =
            ownState?.inactiveReason === "signed_out"
              ? ownState
              : list.find((account) => account.inactiveReason === "signed_out");
          if (signedOut) return failure(registry.get(signedOut.id) ?? own, "login");
          return inactiveError(own.id);
        }
        const reset = Math.min(...active.map(reopens));
        if (turn.kind === "primary" && !turn.request.signal.aborted)
          recordLimit(sessionID, Number.isFinite(reset) ? reset : Date.now() + staleAfter);
        return apiError(429, "rate_limit_error", "Every Claude account is capped.");
      }
      const kept = registry.get(own.sticky.get(sessionID) ?? "");
      const preferred = route.top ? [own, kept?.main && kept] : [kept ?? own];
      for (const account of [...preferred, ...choices]) {
        if (!account || !choices.includes(account) || route.tried.has(account)) continue;
        if (route.fixed && account !== own) continue;
        route.tried.add(account);
        const found = await account.credentials.get();
        if (typeof found !== "string") return { account, token: found.accessToken };
        if (found === "shell") return failure(account, found);
        unavailable(route, account, found);
      }
      return exhausted(route, own);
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
      if (!newRoot(session) || defaults(session) !== undefined || session.metadata?.pinned === true) return;
      const base = await initialModel(session);
      if (!base || !registry.get(base.providerID)?.main) return;
      const history = await ctx.session.context({ sessionID });
      if (history.some((message) => message.type === "model-switched")) return;
      const { data } = await ctx.model.list({ types: ["chat"] });
      const listed = data.filter((model) => model.status !== "deprecated");
      const next = open(await survey(base.id), true).find(
        ({ id, main }) => main && !missing(listed, { ...base, providerID: id }),
      );
      if (!next || next.id === base.providerID || typeof (await next.credentials.get()) === "string") return;
      if (defaults(session) !== undefined) return;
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

    const composer = async (
      turn: Turn & { agent: Agent.ID },
      draft: Draft | undefined,
      cache: Lifetime,
      top: boolean,
    ) => {
      const { sessionID, kind, agent } = turn;
      const [source] = await Promise.all([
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
          const session = await ctx.session.get({ sessionID: event.sessionID });
          const top = !session.parentID;
          const pin = pinned(session);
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
          const model = draft?.model ?? event.model.id;
          const route: Route = { top, fixed: !!pin, tried: new Set() };
          const [selected, build] = await Promise.all([
            acquire(own, event, model, route),
            composer(event, draft, cache, top),
          ]);
          if (selected instanceof Response) {
            event.response = selected;
            return;
          }
          const { account, token } = selected;
          const state: Signed = {
            url: url.href,
            base,
            model,
            account,
            token,
            route,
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
          const { route } = state;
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
          const settle = async (
            target: Signed,
            token: string,
            response: Response,
          ): Promise<Response | Failure | "inactive"> => {
            const { account } = target;
            const oauthBlocked = async (res: Response, currentToken: string) => {
              if (res.status !== 401 && res.status !== 403) return false;
              const text = await res
                .clone()
                .text()
                .catch(() => "");
              if (!isOAuthNotAllowed(text)) return false;
              await recordOAuthBlocked(account.id, account.configDir, currentToken);
              await res.body?.cancel();
              return true;
            };
            if (await oauthBlocked(response, token)) return "inactive";
            if (response.status === 401) {
              await response.body?.cancel();
              const next = await account.credentials.renew(token);
              if (typeof next === "string") return next;
              token = next.accessToken;
              response = await send(target, token);
              if (await oauthBlocked(response, token)) return "inactive";
            }
            if (response.status === 401) {
              await response.body?.cancel();
              account.credentials.reject(token);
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
            for (const next of open(await survey(state.model), route.top)) {
              if (route.tried.has(next)) continue;
              route.tried.add(next);
              const tried = await attempt(next);
              if (typeof tried === "string") {
                unavailable(route, next, tried);
                continue;
              }
              const { trial, result } = tried;
              const until = await capped(result, next.id, state.model);
              if (until === undefined) {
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
              if (account === own) own.sticky.delete(sessionID);
              else own.sticky.set(sessionID, account.id);
              if (route.top && account.main && account !== own && event.kind === "primary")
                await serial(sessionID, async () => {
                  if ((await current(event, own)) && !event.request.signal.aborted)
                    await persist(sessionID, event.model, account.id);
                }).catch((error: unknown) => {
                  log(Effect.logWarning("anthropic: default lookup failed", { sessionID, error: String(error) }));
                });
            }
            event.response = transformResponseStream(observe(state, event, response));
          };

          const settled = await settle(state, state.token, watch(state.account, event.response));
          if (typeof settled === "string") {
            if (settled === "shell") {
              event.response = failure(state.account, settled);
              return;
            }
            unavailable(route, state.account, settled);
            const moved = route.fixed ? undefined : await move(state.account);
            if (moved) await finish(moved);
            else event.response = exhausted(route, own);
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
                Effect.logWarning("anthropic: no usable Claude account after cap", {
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
    const release = [...coordinators.values()].map((credentials) => credentials.listen(log));
    const controller = new AbortController();
    void (async () => {
      for await (const { data } of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal }))
        served.forget(data.sessionID);
    })().catch((error: unknown) => {
      if (!controller.signal.aborted)
        log(Effect.logWarning("anthropic: watch sessions failed", { error: String(error) }));
    });
    return () => {
      controller.abort();
      release.forEach((close) => close());
    };
  },
});
