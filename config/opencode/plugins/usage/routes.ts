import type { ModelInfo } from "@opencode/client/promise";
import { ACTIVITY_BINS, type Activity, type FreeOutcome } from "./rpc.ts";

export const ROUTES = new Map([
  ["opencode", "Zen"],
  ["opencode-go", "Go"],
]);
const ALIASES: readonly (readonly [RegExp, string])[] = [
  [/^deepseek-.*-flash/, "Flash"],
  [/^subq-/, "SubQ"],
  [/^big-pickle/, "Pickle"],
];
const NOISE = new Set(["free", "contributor"]);
const TRAINING = new Set(["opencode-go/beam-contributor", "opencode-go/iceman-contributor-free"]);
const ALIAS_WIDTH = 8;
const ACTIVITY_STALE_MS = 10 * 60_000;
const IDLE: readonly number[] = Array(ACTIVITY_BINS).fill(0);

export type Route = Pick<FreeOutcome, "providerID" | "modelID">;
export type Bins = readonly (number | null)[];
export type FreeRow = Route & { alias: string; eligible: boolean; bins?: Bins; total?: number; resetAt?: number };
type Model = Pick<ModelInfo, "providerID" | "id" | "name" | "type" | "enabled" | "cost">;

export const routeKey = ({ providerID, modelID }: Route) => `${providerID}/${modelID}`;

export function freeRows(
  outcomes: Readonly<Record<string, FreeOutcome>>,
  models: readonly Model[] | undefined,
  activity: Activity | undefined,
  now: number,
): FreeRow[] {
  const listed = (models ?? []).filter(free).map(({ providerID, id }) => ({ providerID, modelID: id }));
  const limited = Object.values(outcomes).filter(({ resetAt }) => resetAt !== undefined && resetAt > now);
  const routes = new Map([...listed, ...limited].map((route) => [routeKey(route), route]));
  for (const key of TRAINING) routes.delete(key);
  const eligible = new Set(listed.map(routeKey));
  const order = [...ROUTES.keys()];
  const recent = activity && now - activity.at < ACTIVITY_STALE_MS ? activity.routes : undefined;
  return Array.from(routes, ([key, { providerID, modelID }]): FreeRow => {
    const resetAt = outcomes[key]?.resetAt;
    const bins = recent && (recent[key] ?? IDLE);
    const model = models?.find((model) => model.providerID === providerID && model.id === modelID);
    return {
      providerID,
      modelID,
      alias: alias(modelID, model?.name),
      eligible: eligible.has(key),
      bins,
      total: bins?.every((value) => value !== null)
        ? bins.reduce<number>((sum, value) => sum + (value ?? 0), 0)
        : undefined,
      resetAt: resetAt !== undefined && resetAt > now ? resetAt : undefined,
    };
  }).toSorted(
    (a, b) =>
      order.indexOf(a.providerID) - order.indexOf(b.providerID) ||
      a.alias.localeCompare(b.alias) ||
      a.modelID.localeCompare(b.modelID),
  );
}

function free(model: Model) {
  return (
    ROUTES.has(model.providerID) &&
    model.enabled &&
    (model.type ?? "chat") === "chat" &&
    model.cost.length > 0 &&
    model.cost.every(({ input, output, cache }) => input === 0 && output === 0 && cache.read === 0 && cache.write === 0)
  );
}

function alias(modelID: string, name = modelID.replaceAll("-", " ")) {
  const known = ALIASES.find(([pattern]) => pattern.test(modelID));
  if (known) return known[1];
  const word = name.split(" ").find((part) => part && !/\d/.test(part) && !NOISE.has(part.toLowerCase())) ?? name;
  const head = word.charAt(0).toUpperCase() + word.slice(1);
  return head.length > ALIAS_WIDTH ? `${head.slice(0, ALIAS_WIDTH - 1)}…` : head;
}
