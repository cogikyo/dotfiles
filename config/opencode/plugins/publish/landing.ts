import { Effect } from "effect";
import { inspect } from "../guard/release.ts";
import type { Entry } from "./pending.ts";

export const drift = Effect.fn("publish.drift")(function* (entry: Entry) {
  if (!entry.local) return;
  const refs = yield* inspect(entry.local);
  if (refs !== "same") return refs === "unknown" || refs === "tip" ? ("unknown" as const) : ("refs" as const);
});
