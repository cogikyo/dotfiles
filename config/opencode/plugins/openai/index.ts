import { type Credential, Integration, Model, Plugin, Provider } from "@opencode/plugin/effect";
import type { SessionHttpRequest } from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import { Effect, Fiber, Semaphore } from "effect";
import { codexAccount, codexProvider } from "../usage/openai.ts";
import { usageProviders } from "../usage/providers.ts";
import { capacity, inspect, invalidate, type State } from "./pool.ts";
import { watch } from "./response.ts";
import { api } from "./rpc.ts";

const providerID = Provider.ID.make(usageProviders.openai.id);
const integrationID = Integration.ID.make(providerID);
const guarded = "codex-guard://openai";
const upstream = "https://chatgpt.com/backend-api/codex";
const target = "ChatGPT-Account-Id";
type Flight = { state: State; label: string; finish: () => void; detach: () => void };
const key = Symbol.for("opencode.openai.pending");
const switching = Symbol.for("opencode.openai.switching");
const host = globalThis as typeof globalThis & { [key]?: WeakMap<Request, Flight>; [switching]?: Semaphore.Semaphore };
const pending = (host[key] ??= new WeakMap());
const lock = (host[switching] ??= Semaphore.makeUnsafe(1));

function limit() {
  return Response.json(
    {
      error: {
        type: "usage_limit_reached",
        code: "insufficient_quota",
        message: "OpenAI usage limit reached. No login has confirmed included usage left.",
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
  return list.filter((item) => item !== undefined);
});

function signed(request: Request, account: string, access: string) {
  const headers = new Headers(request.headers);
  for (const name of ["x-api-key", "api-key", "openai-organization", "openai-project"]) headers.delete(name);
  headers.set("authorization", `Bearer ${access}`);
  headers.set(target, account);
  const url = request.url.replace(`${guarded}/`, `${upstream}/`);
  if (!url.startsWith(`${upstream}/`)) return;
  return new Request(url, { method: request.method, headers, body: request.body, signal: request.signal });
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

const route = Effect.fnUntraced(function* (ctx: Plugin.Context, request: Request) {
  const accounts = yield* logins(ctx).pipe(Effect.orElseSucceed(() => []));
  if (!accounts.length) {
    yield* Effect.logWarning("openai: guard blocked", usage("OpenAI [unknown]"));
    return;
  }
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
    const switched = item !== own;
    const activated = !switched || item.active || (yield* activate(ctx, item.id));
    if (!activated || !capacity(state).open) {
      yield* Effect.logWarning("openai: guard blocked", usage(spec.label, state));
      continue;
    }
    const sent = signed(request, login.account, login.access);
    if (!sent) {
      yield* Effect.logWarning("openai: guard blocked", usage(spec.label, state));
      return;
    }
    state.inFlight++;
    return { request: sent, state, label: spec.label, switched };
  }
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
        const result = yield* route(ctx, event.request);
        if (!result) {
          event.response = limit();
          return;
        }
        const { request, state, label, switched } = result;
        const finish = () => {
          if (!pending.delete(request)) return;
          state.inFlight--;
          request.signal.removeEventListener("abort", finish);
        };
        const detach = Fiber.getCurrent()!.addObserver(() => {
          invalidate(state);
          finish();
        });
        pending.set(request, { state, label, finish, detach });
        request.signal.addEventListener("abort", finish, { once: true });
        if (switched) yield* Effect.logInfo("openai: account switched", usage(label, state));
        event.request = request;
      }),
      { providerID },
    );

    yield* ctx.session.hook(
      "http.response",
      (event) =>
        Effect.promise(async () => {
          const flight = pending.get(event.request);
          if (!flight) return;
          const { state, label, finish, detach } = flight;
          event.response = await watch(state, event.response, (changes) => {
            finish();
            if (event.kind === "primary" && changes.length)
              log(Effect.logInfo("openai: usage changed", { label, changes }));
          });
          detach();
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
