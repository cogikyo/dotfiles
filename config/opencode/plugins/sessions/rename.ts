import type { Plugin } from "@opencode/plugin";
import type { RpcCallContext } from "@opencode/plugin/promise/rpc";
import { pinned } from "../retitle/rpc.ts";
import { inventory } from "./inventory.ts";
import { active, casing, eligible, maintainer } from "./roles.ts";
import { titleIssue, type api, type Rename } from "./rpc.ts";
import { split } from "./tags.ts";
import { serial } from "./writes.ts";

type Context = RpcCallContext<(typeof api)["methods"]["setTitle"]>;

export function rename(ctx: Plugin.Context, store: string) {
  return ({ sessionID, expected, title }: Rename, context: Context) =>
    serial(sessionID, async () => {
      const refuse = (type: "stale" | "child_session" | "refusals" | "invalid", why: string) =>
        context.error(type, `sessions: ${sessionID} ${why}`, { sessionID });
      const session = await ctx.session.get({ sessionID });
      if (session.parentID) return refuse("child_session", "is a child session; only roots are renamed");
      if (inventory(store).hidden.has(sessionID)) return refuse("refusals", "is hidden by the refusals flag");
      if (!eligible(session)) return refuse("stale", "is closed or archived");
      if ((session.title ?? "") !== expected) return refuse("stale", "has a different title now");
      const assignment = active(session);
      const userTitle = casing(title, assignment);
      const issue =
        titleIssue(userTitle) ??
        (maintainer(assignment) && pinned(userTitle) ? "a Maintainer's title is never all caps" : undefined);
      if (issue) return refuse("invalid", `can't take that name: ${issue}`);
      const next = split(expected).prefix + userTitle;
      if (next !== expected)
        await ctx.session.update({ sessionID, title: next, metadata: { ...session.metadata, userTitle } });
      return { title: next };
    });
}
