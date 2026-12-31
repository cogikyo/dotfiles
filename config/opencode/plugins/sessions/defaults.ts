import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { candidate, format, type Ref } from "../lanes/pick.ts";
import { assign, managed } from "./choices.ts";
import { blocked, cooling } from "./quota.ts";
import { active, type Assignment, defaultModel, kind, onDefault, provider } from "./roles.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

const key = (model: Ref) => format({ ...model, providerID: provider(model.providerID) });
const selected = (session: Session) => (session.model ? key(session.model) : null);

function record(ctx: Plugin.Context, session: Session, roleModel: true | string | null) {
  if (session.metadata?.roleModel === roleModel) return;
  return ctx.session.update({ sessionID: session.id, metadata: { ...session.metadata, roleModel } });
}

export async function recordRecovery(ctx: Plugin.Context, session: Session, model: Ref) {
  const assignment = active(session);
  if (!assignment || managed(ctx, session)) return;
  return record(ctx, session, onDefault(kind(assignment), model) ? true : key(model));
}

export async function modelChanged(ctx: Plugin.Context, session: Session) {
  if (selected(session) !== session.metadata?.roleModel && (await pending(ctx, session)))
    return record(ctx, session, true);
}

export function newRole(session: Session, previous: Assignment | null) {
  const role = active(session);
  return role && (!previous || kind(previous) !== kind(role));
}

async function pending(ctx: Plugin.Context, session: Session) {
  const assignment = active(session);
  if (!assignment || session.metadata?.pinned === true || session.metadata?.roleModel === true) return;
  if (managed(ctx, session)) return;
  return kind(assignment);
}

export async function applyDefault(ctx: Plugin.Context, session: Session) {
  const role = await pending(ctx, session);
  if (!role || blocked(ctx, session)) return;
  const fallback = session.metadata?.roleModel;
  const current = selected(session);
  const prefer =
    !session.fork && typeof session.metadata?.prefer === "string"
      ? Model.Ref.parse(session.metadata.prefer)
      : undefined;
  const target = defaultModel(role);
  const preferred = role !== "coordinator" && prefer;
  if (
    (preferred ? current === key(preferred) : onDefault(target, session.model)) ||
    (fallback !== undefined && fallback !== current)
  )
    return record(ctx, session, true);

  const { data } = await ctx.model.list({ types: ["chat"] });
  const { open, roomAt } = await candidate(data, preferred ? { ...preferred, modelID: preferred.id } : target, "root");
  if (fallback !== undefined && (!open || cooling(open, 0, roomAt))) return;

  const sessionID = session.id;
  const fresh = await ctx.session.get({ sessionID });
  if (
    fresh.time.busy !== session.time.busy ||
    (await pending(ctx, fresh)) !== role ||
    fresh.metadata?.roleModel !== fallback
  )
    return;
  if (selected(fresh) !== current) return record(ctx, fresh, true);
  if (!open) return record(ctx, fresh, current);
  await assign(ctx, sessionID, open);
  await record(ctx, fresh, true);
}
