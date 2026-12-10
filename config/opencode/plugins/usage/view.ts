import { sameReset } from "./burn.ts";
import { usageProvider } from "./providers.ts";
import type { ProviderUsage } from "./types.ts";

export const PLACEHOLDER_LABELS = ["H", "W"] as const;

export type UsageView = Pick<ProviderUsage, "id" | "label" | "resets" | "note" | "noteKind"> & {
  readonly windows: ReadonlyArray<ProviderUsage["windows"][number]>;
  readonly placeholders?: ReadonlyArray<string>;
};

export function displayRows(provider: UsageView) {
  const failedUnits = provider.noteKind === "error" && provider.windows.some((window) => window.units);
  const windows = failedUnits ? [] : rows(provider.windows);
  const placeholders = provider.placeholders?.length
    ? provider.placeholders
    : provider.windows.length
      ? provider.windows.map((window) => window.label)
      : (usageProvider(provider.id)?.placeholders ?? PLACEHOLDER_LABELS);
  return { windows, placeholders };
}

// Anthropic can report weekly sub-limit resets minutes apart from W.
function rows(windows: UsageView["windows"]) {
  const weekly = Date.parse(windows.find((window) => window.label === "W")?.resetAt ?? "");
  return windows
    .map((window) => ({
      window,
      scoped: window.label !== "W" && sameReset(Date.parse(window.resetAt ?? ""), weekly),
    }))
    .filter(({ window, scoped }) => !scoped || Math.round(window.usedPercent ?? 0) > 0);
}
