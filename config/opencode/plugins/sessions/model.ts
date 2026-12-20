import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { Rpc } from "@opencode/plugin/rpc";
import { Model } from "@opencode/schema/model";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { TokenUsage } from "@opencode/schema/token-usage";
import { Schema } from "effect";
import { claudeAccounts } from "../anthropic/accounts.ts";
import { all, mains, pick } from "../anthropic/pool.ts";
import {
  candidate,
  chosen,
  collab,
  current,
  explicit,
  hiddenRoot,
  managed,
  ready,
  remember,
  replace,
  revision,
  supported,
} from "./choices.ts";
import { picks, pool } from "./picks.ts";
import type { api, Choice } from "./rpc.ts";
import { serial } from "./writes.ts";

type Listed = {
  readonly providerID: string;
  readonly id: string;
  readonly variants: readonly { readonly id: string }[];
};

type Named = Listed & { readonly name: string };

type Ref = { providerID: string; id: string; variant?: string };

type Refusal = {
  reason: "child_session" | "refusals" | "model_unavailable" | "variant_unavailable";
  text: string;
};

type Target = { ref: Ref; intent?: Ref } | Refusal;

const refuse = (reason: Refusal["reason"], text: string): Refusal => ({ reason, text });

const most = 8;

const accounts = new Set<string>(mains.map((account) => account.id));

const pooled = (list: readonly Named[]) =>
  list
    .filter((info) => accounts.has(info.providerID))
    .map(({ id, name, variants }) => ({ providerID: pool, id, name, variants }));

const aliased = (list: readonly Named[]) => [...list.filter((info) => info.providerID !== pool), ...pooled(list)];

const offered = (found: readonly Listed[]) => [
  ...new Set(found.flatMap((info) => info.variants.map((option) => option.id))),
];

function lacks(list: readonly Listed[], ref: Ref) {
  const found = list.filter((info) => info.providerID === ref.providerID && info.id === ref.id);
  if (!found.length) return refuse("model_unavailable", `${ref.providerID}/${ref.id} is not an available model`);
  const variants = offered(found);
  if (ref.variant && !variants.includes(ref.variant))
    return refuse(
      "variant_unavailable",
      `${ref.providerID}/${ref.id} has no ${ref.variant} variant; it has ${variants.join(", ") || "none"}`,
    );
  return undefined;
}

export const missing = (list: readonly Listed[], ref: Ref) => lacks(list, ref)?.text;

export async function available(ctx: Plugin.Context, tool: string, text: string) {
  const ref = Model.Ref.parse(text);
  const why = missing((await ctx.model.list()).data, ref);
  if (why) throw new Error(`${tool}: ${why}`);
  return ref;
}

function validate(list: readonly Named[], ref: Ref) {
  const why = missing(ref.providerID === pool ? pooled(list) : list, ref);
  if (why) throw new Error(`sessions: ${why}`);
}

export async function apply(ctx: Plugin.Context, ref: Ref) {
  if (!supported(ctx.app)) throw new Error("sessions: this host cannot select a model before each reply");
  if (ref.providerID === claudeAccounts.trend.id) throw new Error("sessions: Trend cannot be a root default");
  const { data } = await ctx.model.list({ types: ["chat"] });
  validate(
    data.filter((info) => info.status !== "deprecated"),
    ref,
  );
  return replace(ctx.app, ref);
}

const runSelection = Rpc.define({
  id: "experimental.run-selection",
  methods: {
    capture: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ sessionID: Schema.optional(Session.ID), launched: Schema.optional(Schema.Finite) }),
      ),
      output: Schema.toStandardSchemaV1(Schema.NullOr(Schema.String)),
    },
    stage: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          sessionID: Session.ID,
          messageID: SessionMessage.ID,
          revision: Schema.NullOr(Schema.String),
          model: Model.Ref,
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Boolean),
    },
  },
  events: {},
});

type Selection =
  | {
      source: "command" | "agent";
      sessionID: string;
      agent?: string;
      model: Ref;
      defer?: () => SessionMessage.ID | undefined;
    }
  | { source: "prompt"; sessionID: string; messageID: string; commit?: () => void };

type TurnHost = Plugin.Context & {
  session: {
    hook(name: "experimental.turn", run: (event: { sessionID: string }) => Promise<void>): Promise<unknown>;
    hook(name: "experimental.selection", run: (event: Selection) => Promise<void>): Promise<unknown>;
  };
};

const turnHost = (ctx: Plugin.Context): ctx is TurnHost => supported(ctx.app);

const key = Symbol.for("opencode.sessions.run-selection");
type Pending = Map<string, { sessionID: string; commit: () => void; timer: ReturnType<typeof setTimeout> }>;
const host = globalThis as typeof globalThis & { [key]?: Pending };

export async function replies(ctx: Plugin.Context) {
  if (!turnHost(ctx)) return;
  const pending: Pending = (host[key] ??= new Map());
  const stage = (sessionID: string, messageID: string, ref: Ref, captured: string | null) => {
    if (pending.has(messageID)) throw new Error("Duplicate pending run selection");
    const timer = setTimeout(() => pending.delete(messageID), 300_000);
    timer.unref();
    pending.set(messageID, {
      sessionID,
      timer,
      commit() {
        const choice = current(ctx.app);
        if (!choice || captured !== revision(choice, sessionID)) return;
        remember(choice, sessionID, ref.variant === "default" ? { providerID: ref.providerID, id: ref.id } : ref);
      },
    });
  };
  await ctx.rpc.register(runSelection, {
    async capture({ sessionID, launched }) {
      const choice = current(ctx.app);
      return choice ? revision(choice, sessionID, launched) : null;
    },
    async stage(input) {
      const choice = current(ctx.app);
      if (!choice) return false;
      const root = await ctx.session.get({ sessionID: input.sessionID });
      if (!(await managed(ctx, root, choice))) return false;
      stage(input.sessionID, input.messageID, input.model, input.revision);
      return true;
    },
  });
  await ctx.session.hook("experimental.selection", async (event) => {
    if (event.source === "prompt") {
      const entry = pending.get(event.messageID);
      if (entry?.sessionID !== event.sessionID) return;
      pending.delete(event.messageID);
      clearTimeout(entry.timer);
      event.commit = entry.commit;
      return;
    }
    const choice = current(ctx.app);
    const captured = choice && revision(choice, event.sessionID);
    const root = await ctx.session.get({ sessionID: event.sessionID });
    const target = event.agent ? { ...root, agent: event.agent } : root;
    if (!(await candidate(ctx, target))) return;
    event.defer = () => {
      if (!current(ctx.app)) return;
      const id = SessionMessage.ID.create();
      if (event.source === "command" && captured) stage(event.sessionID, id, event.model, captured);
      return id;
    };
  });
  await ctx.session.hook("experimental.turn", async ({ sessionID }) => {
    const choice = current(ctx.app);
    if (!choice) return;
    await serial(sessionID, async () => {
      const root = await ctx.session.get({ sessionID });
      if (!(await managed(ctx, root, choice))) return;
      const pin = chosen(choice, sessionID);
      if (!pin && !ready(ctx.app, root)) return;
      const ref = pin ?? choice.model;
      const { data: list } = await ctx.model.list({ types: ["chat"] });
      validate(list, ref);
      if (ref.providerID !== pool) return ctx.session.switchModel({ sessionID, model: ref });
      const eligible = mains.filter((account) => !missing(list, { ...ref, providerID: account.id }));
      const fresh = root.time.idle === undefined && TokenUsage.total(root.tokens) === 0;
      const previous = (!fresh || pin) && root.model?.id === ref.id ? root.model.providerID : undefined;
      const { account } = await pick(ref.id, eligible, pin && !fresh ? "manual" : "launch", previous);
      await ctx.session.switchModel({ sessionID, model: { ...ref, providerID: account.id } });
    });
  });
}

export async function select(
  ctx: Plugin.Context,
  sessionID: string,
  target: (list: readonly Named[]) => Target | Promise<Target>,
  hidden: (session: { id: string; title?: string }) => boolean,
) {
  const choice = current(ctx.app);
  return serial(sessionID, async () => {
    const session = await ctx.session.get({ sessionID });
    if (session.parentID) return refuse("child_session", `${sessionID} is a child session; lanes route child models`);
    if (hidden(session)) return refuse("refusals", `${sessionID} is hidden from agents by the refusals flag`);
    const list = (await ctx.model.list()).data;
    const selected = await target(list);
    if ("reason" in selected) return selected;
    const { ref, intent = ref } = selected;
    const refusal = lacks(list, ref);
    if (refusal) return refusal;
    if (choice && explicit(ctx.app, choice, session, intent)) {
      const { busy, idle } = session.time;
      if (busy !== undefined && busy > (idle ?? -1) && (await collab(ctx, session))) return { session, ref };
    }
    await ctx.session.switchModel({ sessionID: session.id, model: ref });
    return { session, ref };
  });
}

export async function models(ctx: Plugin.Context) {
  const list = (await ctx.model.list()).data;
  const view = aliased(list);
  return picks.flatMap((option) => {
    const found = view.filter((info) => info.providerID === option.providerID && info.id === option.modelID);
    const variants = offered(found);
    return variants.includes(option.variant) && variants.length <= most ? [{ ...option, variants }] : [];
  });
}

const entries = 200;

const slug = /^[a-z0-9._-]{1,64}$/;

const effort = /^[a-z0-9_-]{1,32}$/;

const fits = (name: string) =>
  name.isWellFormed() && !/^\p{White_Space}*$/u.test(name) && /^.{0,64}$/su.test(name) && !/\p{Cc}/u.test(name);

export async function catalog(ctx: Plugin.Context) {
  const list = (await ctx.model.list()).data;
  const view = aliased(list).filter((info) => !accounts.has(info.providerID));
  const found = Map.groupBy(view, (info) => `${info.providerID}/${info.id}`).values();
  return [...found]
    .flatMap((group) => {
      const [{ providerID, id: modelID, name }] = group;
      if (!slug.test(providerID) || !slug.test(modelID)) return [];
      const variants = offered(group);
      return [
        {
          providerID,
          modelID,
          name: fits(name) ? name : modelID,
          variants: variants.length > most ? [] : variants.filter((variant) => effort.test(variant)),
        },
      ];
    })
    .toSorted((left, right) => left.providerID.localeCompare(right.providerID) || left.name.localeCompare(right.name))
    .slice(0, entries);
}

export async function setModel(
  ctx: Plugin.Context,
  store: string,
  { sessionID, providerID, modelID, variant }: typeof Choice.Type,
  context: RpcCallContext<(typeof api)["methods"]["setModel"]>,
) {
  const ref = { providerID, id: modelID, ...(variant ? { variant } : {}) };
  const result = await select(
    ctx,
    sessionID,
    async (list) => {
      if (providerID !== pool) return { ref };
      const refusal = lacks(pooled(list), ref);
      if (refusal) return refusal;
      const eligible = all.filter((account) => !lacks(list, { ...ref, providerID: account.id }));
      const { account } = await pick(modelID, eligible);
      return { ref: { ...ref, providerID: account.id }, intent: account.main ? ref : undefined };
    },
    (session) => hiddenRoot(store, session.id),
  );
  if ("reason" in result) return context.error(result.reason, `sessions: ${result.text}`, { sessionID });
  return result.ref;
}
