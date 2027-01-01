import { type Credential, Integration, Model, Plugin, Provider } from "@opencode/plugin/effect";
import type { SessionHttpRequest } from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { Effect, Predicate, Semaphore, Stream } from "effect";
import { serving } from "../sessions/served.ts";
import { codexAccount, codexProvider } from "../usage/openai.ts";
import { usageProviders } from "../usage/providers.ts";
import { capacity, inspect, invalidate, leader, survey, track, type State } from "./pool.ts";
import { card, forRequest, release, unavailable } from "./preference.ts";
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

const unicodeProperty = /(?:^|[^\\])(?:\\\\)*\\[pP]\{[a-zA-Z]/u;
const schemaMaps = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
]);
const subschemas = new Set([
  "items",
  "prefixItems",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "additionalProperties",
  "unevaluatedProperties",
  "contentSchema",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
]);

function omitUnicodePatterns(schema: unknown) {
  if (Array.isArray(schema)) return schema.forEach(omitUnicodePatterns);
  if (!Predicate.isObject(schema)) return;
  if (typeof schema.pattern === "string" && unicodeProperty.test(schema.pattern)) delete schema.pattern;
  for (const [key, value] of Object.entries(schema)) {
    if (subschemas.has(key)) omitUnicodePatterns(value);
    else if (schemaMaps.has(key) && Predicate.isObject(value)) Object.values(value).forEach(omitUnicodePatterns);
  }
}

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

const accountKey = (sessionID: Session.ID) => `account/${sessionID}`;

function prior(message: SessionMessage.Info) {
  if (message.type !== "assistant") return message.type === "compaction" || message.type === "idle";
  return message.content.length > 0 || message.time.completed !== undefined || !!message.finish || !!message.error;
}

const placement = Effect.fnUntraced(function* (
  ctx: Plugin.Context,
  { sessionID, kind }: SessionHttpRequest,
  accounts: Effect.Success<ReturnType<typeof logins>>,
  session: Session.Info | undefined,
) {
  const key = accountKey(sessionID);
  const saved = yield* ctx.storage.get(key);
  if (typeof saved === "string") return { key, saved, account: saved };
  if (kind !== "primary" || !session || session.fork || session.time.idle !== undefined) return;
  const history = yield* ctx.session.context({ sessionID });
  if (history.some(prior)) return;
  const candidates = accounts.flatMap(({ spec, login }) => (login ? [{ spec, account: login.account }] : []));
  return { key, saved, account: leader(yield* Effect.promise(() => survey(candidates)))?.account };
});

const order = Effect.fnUntraced(function* (ctx: Plugin.Context, event: SessionHttpRequest) {
  const accounts = yield* logins(ctx).pipe(Effect.orElseSucceed(() => []));
  if (!accounts.length) return;
  const { first, session } = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(
    Effect.map((info) => ({ first: forRequest(ctx.app.channel, info, event.agent), session: info })),
    Effect.catchCause(() =>
      Effect.logWarning("openai: preference lookup failed").pipe(
        Effect.as({ first: unavailable(event.sessionID), session: undefined }),
      ),
    ),
  );
  if (first) {
    const priority = (item: (typeof accounts)[number]) => Number(!!item.login && item.spec.id === card(first));
    const choices = accounts.toSorted((a, b) => priority(b) - priority(a));
    return { own: choices[0], choices, first, remember: undefined };
  }
  const placed = yield* placement(ctx, event, accounts, session).pipe(
    Effect.catchCause((cause) => Effect.logWarning("openai: account lookup failed", cause).pipe(Effect.as(undefined))),
  );
  const preferred = placed?.account ?? event.request.headers.get(target);
  const own = accounts.find((item) => (preferred ? item.login?.account === preferred : item.active));
  const choices = own
    ? [own, ...accounts.filter((item) => item !== own)]
    : accounts.toSorted((a, b) => Number(b.active) - Number(a.active));
  const run = Effect.runPromiseWith(yield* Effect.context());
  const remember = async (account: string, signal: AbortSignal) => {
    if (!placed || event.kind !== "primary" || placed.saved === account || signal.aborted) return;
    await run(
      Effect.suspend(() => ctx.storage.set(placed.key, account)).pipe(
        Effect.catchCause((cause) => Effect.logWarning("openai: account save failed", cause)),
      ),
    );
  };
  return { own, choices, first, remember: first === null ? undefined : remember };
});

const accepted = new Set<string>();

const route = Effect.fnUntraced(function* (
  ctx: Plugin.Context,
  event: SessionHttpRequest,
  log: (effect: Effect.Effect<void>) => void,
  served: ReturnType<typeof serving>,
) {
  const { request, kind } = event;
  if (!request.url.startsWith(`${guarded}/`)) return limit();
  const url = request.url.replace(`${guarded}/`, `${upstream}/`);
  const selection = yield* order(ctx, event);
  if (!selection) {
    yield* Effect.logWarning("openai: guard blocked", usage("OpenAI [unknown]"));
    return limit();
  }
  const { own, choices, first, remember } = selection;
  const body = request.body ? yield* Effect.promise(() => request.arrayBuffer()) : undefined;
  for (const item of choices) {
    const { spec, login } = item;
    const state = login && (yield* Effect.promise(() => inspect(spec, login)));
    if (!login || !state || !capacity(state).open) {
      yield* Effect.logWarning("openai: guard blocked", usage(spec.label, state));
      continue;
    }
    const label = spec.label;
    if (item !== own) {
      if ((first === undefined || first === "cogikyo-first") && !item.active && !(yield* activate(ctx, item.id))) {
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
        const abort = AbortSignal.any([signal, request.signal, flight.signal]);
        const result = await fetch(url, {
          method: request.method,
          headers: signed(request, login.account, login.access),
          body,
          redirect: "error",
          signal: abort,
          timeout: false,
        });
        return await watch(state, result, {
          signal: flight.signal,
          async accept() {
            if (abort.aborted) return;
            served.accept(event, spec.id);
            const preference = first === null ? "unknown" : (first ?? "auto");
            const key = `${preference}/${label}/${kind}`;
            if (!accepted.has(key)) {
              accepted.add(key);
              log(Effect.logInfo("openai: guard accepted", { preference, label, kind }));
            }
            await remember?.(login.account, abort);
          },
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
    yield* ctx.model.transform((editor) => {
      for (const model of editor.list(providerID)) {
        if (!model.variants.some((variant) => variant.id === "persistent")) continue;
        editor.update(providerID, model.id, (draft) => {
          draft.variants = draft.variants.filter((variant) => variant.id !== "persistent");
        });
      }
    });

    for (const name of ["context", "compaction", "generate"] as const) {
      yield* ctx.session.hook(
        name,
        ({ tools }) =>
          Effect.sync(() => {
            for (const tool of Object.values(tools)) omitUnicodePatterns(tool.input);
          }),
        { providerID },
      );
    }

    const log = Effect.runForkWith(yield* Effect.context());
    const run = Effect.runPromiseWith(yield* Effect.context());
    const served = serving(
      {
        session: (sessionID) => run(ctx.session.get({ sessionID })),
        set: (key, value) => run(ctx.storage.set(key, value)),
        remove: (key) => run(ctx.storage.remove(key)),
      },
      log,
    );
    yield* ctx.session.hook("experimental.step", ({ sessionID, first }) =>
      Effect.sync(() => {
        if (first) release(sessionID);
      }),
    );
    yield* ctx.event
      .subscribe({
        types: [
          "session.deleted",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
        ],
      })
      .pipe(
        Stream.runForEach(({ type, data, created }) => {
          release(data.sessionID, created);
          if (type !== "session.deleted") return Effect.void;
          served.forget(data.sessionID);
          return ctx.storage.remove(accountKey(data.sessionID)).pipe(Effect.catchCause(Effect.logError));
        }),
        Effect.tapCause(Effect.logError),
        Effect.forkScoped({ startImmediately: true }),
      );
    yield* ctx.session.hook(
      "http.request",
      Effect.fnUntraced(function* (event: SessionHttpRequest & { response?: Response }) {
        if (event.response) return;
        event.response = yield* route(ctx, event, log, served);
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
