import { isDeepStrictEqual } from "node:util";
import { checkRouting } from "../usage/guidance.ts";
import { parse } from "./parse.ts";
import { bytes, caps } from "./rpc.ts";
import { match, place } from "./state.ts";
import { proposal } from "./summary.ts";

export async function routePlan(sessionID: string, source: string, before?: string) {
  const plan = parse(source);
  const pairs = before ? match(parse(before).steps, plan.steps) : [];
  const kept = new Set(pairs.filter(({ from, to }) => isDeepStrictEqual(from.owner, to.owner)).map(({ to }) => to));
  const agents = plan.steps.filter((step) => step.owner.kind === "lane" && !kept.has(step)).map(place);
  if (!agents.length) return;
  const { note, reconsider } = await checkRouting(sessionID, { plan: agents });
  if (reconsider) throw new Error(reconsider);
  if (before || !note || !plan.summary || plan.errors.length) return;
  const card = proposal(plan);
  const scope = `Routing note: ${note.scope}`;
  const labels = [scope, "Routing note"];
  if ("pick" in note) labels.unshift(`${scope}, ${note.pick.provider_id}/${note.pick.model_id}#${note.pick.variant}`);
  for (const label of labels) {
    const summary = `${plan.summary} · ${label}`;
    if (Array.from(summary).length <= caps.card.summary && bytes({ ...card, summary }) <= caps.card.bytes)
      return summary;
  }
}
