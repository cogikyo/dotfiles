import { type Credential, Integration, Model, Plugin, Provider } from "@opencode/plugin/effect";
import type { SessionHttpRequest } from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import { Effect, Semaphore } from "effect";
import { codexAccount, codexProvider } from "../usage/openai.ts";
import { usageProviders } from "../usage/providers.ts";
import { capacity, inspect, invalidate, track, type State } from "./pool.ts";
import { failed, watch } from "./response.ts";
import { api } from "./rpc.ts";

const providerID = Provider.ID.make(usageProviders.openai.id);
const integrationID = Integration.ID.make(providerID);
const guarded = "codex-guard://openai";
const upstream = "https://chatgpt.com/backend-api/codex";
const target = "ChatGPT-Account-Id";
const switching = Symbol.for("opencode.openai.switching");
const host = globalThis as typeof globalThis & { [switching]?: Semaphore.Semaphore };
const lock = (host[switching] ??= Semaphore.makeUnsafe(1));

function limit() {
  return Response.json(
    {
      error: {
        type: "usage_limit_reached",
        code: "insufficient_quota",
        message: "OpenAI usage limit reached. No login is open.",
      },
    },
    { status: 429 },
  );
}

const logins = Effect.fnUntraced(function* (ctx: Plugin.Context) {
  const { data } = yield* ctx.integration.get({ integrationID });
  const active = yield* ctx.integration.connection.active(providerID);
  const list = yield* Effect.forEach(
    data.connections,
    (connection) =>
      Effect.gen(function* () {
        if (connection.type !== "credential" || connection.method !== "oauth") return;
        const value = yield* ctx.integration.connection.resolve(connection).pipe(Effect.orElseSucceed(() => undefined));
        const resolved = codexAccount(value);
        return {
          id: connection.id,
          spec: codexProvider(connection.label),
          login: resolved && "access" in resolved ? resolved : undefined,
          active: active?.type === "credential" && active.id === connection.id,
        };
      }),
    { concurrency: "unbounded" },
  );
  const accounts = list.filter((item) => item !== undefined);
  const protectedAccounts = new Map(
    accounts.filter((item) => item.spec.protected).map((item) => [item.login?.account, item.spec]),
  );
  for (const item of accounts) {
    if (item.login) item.spec = protectedAccounts.get(item.login.account) ?? item.spec;
  }
  return accounts;
});

function signed(request: Request, account: string, access: string) {
  const headers = new Headers(request.headers);
  for (const name of ["x-api-key", "api-key", "openai-organization", "openai-project"]) headers.delete(name);
  headers.set("authorization", `Bearer ${access}`);
  headers.set(target, account);
  return headers;
}

function usage(label: string, state?: State) {
  const room = state && capacity(state);
  return { label, window: room?.tightest?.label ?? "unknown", usedPercent: room?.tightest?.usedPercent ?? null };
}

const activate = (ctx: Plugin.Context, credentialID: Credential.ID) =>
  lock.withPermit(
    Effect.gen(function* () {
      const current = yield* ctx.integration.connection.active(providerID);
      if (current?.type === "credential" && current.id === credentialID) return true;
      return yield* Effect.isSuccess(ctx.credential.activate({ credentialID }));
    }),
  );

const route = Effect.fnUntraced(function* (
  ctx: Plugin.Context,
  event: SessionHttpRequest,
  log: (effect: Effect.Effect<void>) => void,
) {
  const { request, kind } = event;
  if (!request.url.startsWith(`${guarded}/`)) return limit();
  const url = request.url.replace(`${guarded}/`, `${upstream}/`);
  const accounts = yield* logins(ctx).pipe(Effect.orElseSucceed(() => []));
  if (!accounts.length) {
    yield* Effect.logWarning("openai: guard blocked", usage("OpenAI [unknown]"));
    return limit();
  }
  const body = request.body ? yield* Effect.promise(() => request.arrayBuffer()) : undefined;
  const header = request.headers.get(target);
  const own = accounts.find((item) => (header ? item.login?.account === header : item.active));
  const order = own
    ? [own, ...accounts.filter((item) => item !== own)]
    : accounts.toSorted((a, b) => Number(b.active) - Number(a.active));
  for (const item of order) {
    const { spec, login } = item;
    const state = login && (yield* Effect.promise(() => inspect(spec, login)));
    if (!login || !state || !capacity(state).open) {
      yield* Effect.logWarning("openai: guard blocked", usage(spec.label, state));
      continue;
    }
    const label = spec.label;
    if (item !== own) {
      if (!item.active && !(yield* activate(ctx, item.id))) {
        yield* Effect.logWarning("openai: guard blocked", usage(label, state));
        continue;
      }
      yield* Effect.logInfo("openai: account switched", usage(label, state));
    }
    const response = yield* Effect.promise(async (signal) => {
      if (!capacity(state).open) return;
      const flight = track(state, {
        login,
        log: (trigger, interrupted) => log(Effect.logWarning("openai: protected cut", { label, trigger, interrupted })),
      });
      try {
        const result = await fetch(url, {
          method: request.method,
          headers: signed(request, login.account, login.access),
          body,
          redirect: "error",
          signal: AbortSignal.any([signal, request.signal, flight.signal]),
          timeout: false,
        });
        return await watch(state, result, {
          signal: flight.signal,
          finish(changes) {
            flight.finish();
            if (kind === "primary" && changes.length) log(Effect.logInfo("openai: usage changed", { label, changes }));
          },
        });
      } catch (error) {
        flight.finish();
        if (!flight.signal.aborted) invalidate(state);
        return failed(flight.signal.reason ?? error);
      }
    });
    if (response) return response;
  }
  return limit();
});

export default Plugin.define({
  id: "openai-guard",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.provider.transform((editor) => {
      if (!editor.get(providerID)) return;
      editor.update(providerID, (provider) => {
        provider.settings = { ...provider.settings, transport: "http", baseURL: guarded, encoding: "zstd" };
      });
    });

    const log = Effect.runForkWith(yield* Effect.context());
    yield* ctx.session.hook(
      "http.request",
      Effect.fnUntraced(function* (event: SessionHttpRequest & { response?: Response }) {
        if (event.response) return;
        event.response = yield* route(ctx, event, log);
      }),
      { providerID },
    );

    yield* ctx.rpc
      .register(api, {
        probe: ({ sessionID, modelID }) => {
          const input = {
            sessionID: Session.ID.make(sessionID),
            model: Model.Ref.make({ providerID, id: Model.ID.make(modelID) }),
            history: false,
            prompt: "Reply with OK only.",
          };
          return ctx.session.generate(input).pipe(
            Effect.map(({ text }) => text),
            Effect.orElseSucceed(() => ""),
          );
        },
      })
      .pipe(Effect.orDie);
  }),
});
