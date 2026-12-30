import { sameReset } from "./burn.ts";
import { usageProvider } from "./providers.ts";
import { expiryMS, type ProviderUsage, type UsageWindow } from "./types.ts";

export const PLACEHOLDER_LABELS = ["H", "W"] as const;

export type UsageView = Pick<ProviderUsage, "id" | "label" | "resets" | "note" | "noteKind"> & {
  readonly windows: ReadonlyArray<ProviderUsage["windows"][number]>;
  readonly placeholders?: ReadonlyArray<string>;
};

export function isInactiveProvider(provider: Pick<UsageView, "windows" | "note" | "noteKind">) {
  return provider.windows.length === 0 && provider.note === "inactive" && provider.noteKind === "info";
}

export function displayRows(provider: UsageView, now = Date.now()) {
  if (isInactiveProvider(provider)) return { windows: [], placeholders: [] as readonly string[] };
  const failedUnits = provider.noteKind === "error" && provider.windows.some((window) => window.units);
  const windows = failedUnits ? [] : rows(provider.id, provider.windows, now);
  const placeholders = provider.placeholders?.length
    ? provider.placeholders
    : provider.windows.length
      ? provider.windows.map((window) => window.label)
      : (usageProvider(provider.id)?.placeholders ?? PLACEHOLDER_LABELS);
  return { windows, placeholders };
}

export function displayResets(provider: Pick<UsageView, "id" | "windows" | "resets">, now: number) {
  const resets = provider.resets;
  if (!resets) return undefined;
  if (resets.note) return { note: resets.note, held: [] as const };
  const showFable = activeFable(provider, now);
  const held = resets.held.filter((reset) => expiryMS(reset) > now && (showFable || reset.kind !== "fable"));
  return held.length > 0 ? { held } : undefined;
}

function activeFable(provider: Pick<UsageView, "id" | "windows">, now: number) {
  return (
    provider.id.startsWith("anthropic") &&
    provider.windows.some((window) => window.label === "F" && isActiveFableWindow(window, now))
  );
}

function isActiveFableWindow(window: UsageWindow, now: number) {
  return Math.round(window.usedPercent ?? 0) > 0 && !(Date.parse(window.resetAt ?? "") <= now);
}

// Anthropic can report weekly sub-limit resets minutes apart from W.
function rows(providerID: string, windows: UsageView["windows"], now: number) {
  const anthropic = providerID.startsWith("anthropic");
  const weekly = Date.parse(windows.find((window) => window.label === "W")?.resetAt ?? "");
  return windows
    .map((window) => ({
      window,
      scoped: window.label !== "W" && sameReset(Date.parse(window.resetAt ?? ""), weekly),
    }))
    .filter(({ window, scoped }) => {
      if (anthropic && window.label === "F") return isActiveFableWindow(window, now);
      return !scoped || Math.round(window.usedPercent ?? 0) > 0;
    });
}
