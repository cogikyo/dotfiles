import type { Period, Projection } from "./rpc.ts";

export const HOUR_MS = 60 * 60_000;
export const WEEK_MS = 7 * 24 * HOUR_MS;

export type UsageWindow = {
  label: string;
  usedPercent?: number;
  resetAt?: string;
  period?: Period;
  units?: { balance: number; rate: number };
  projection?: Projection;
};

export type NoteKind = "info" | "warn" | "error";

export type ResetKind = "full" | "fable";

export type HeldReset = { kind: ResetKind; count: number; expiresAt?: string };

export type Resets = { held: HeldReset[]; fetchedAt?: number; note?: string };

export type Billing = {
  balance?: number;
  spent?: number;
  credits?: "unlimited" | "available" | "none";
  seatBlocked?: boolean;
};

export type Codex = Billing & {
  sampledAt?: number;
  blocked?: boolean;
  extra: UsageWindow[];
};

export type ProviderUsage = {
  id: string;
  label: string;
  windows: UsageWindow[];
  codex?: Codex;
  resets?: Resets;
  note?: string;
  noteKind?: NoteKind;
  placeholders?: string[];
};

export type Credential =
  | { type: "oauth"; methodID: string; access: string; metadata?: Readonly<Record<string, unknown>> }
  | { type: "key"; key: string }
  | { type: "external" };

export type Credentials = (integrationID: string) => Promise<Credential | undefined>;

export type ProviderAdapter = {
  id: string;
  label: string;
  placeholders?: string[];
  poll: {
    minFetchIntervalMS: number;
    errorBackoffMS: number;
    warnBackoffMS: number;
    rateLimitBackoffMS: number;
    staleAfterMS: number;
  };
  load(previous?: ProviderUsage): Promise<ProviderUsage>;
} & ({ account?: string } | { account: null; absentAt: number });

export function normalizePercent(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const expanded = value > 0 && value < 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, expanded));
}

export function declaredWindows(usage: ProviderUsage, placeholders?: string[]) {
  if (!placeholders) return usage.windows;
  return usage.windows.filter((window) => placeholders.includes(window.label));
}

export function tally(entries: HeldReset[]): HeldReset[] {
  const merged = new Map<string, HeldReset>();
  for (const { kind, count, expiresAt } of entries) {
    if (!Number.isInteger(count) || count <= 0) continue;
    const ms = Date.parse(expiresAt ?? "");
    const expiry = Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
    const key = `${kind} ${expiry}`;
    const held = merged.get(key);
    if (held) held.count += count;
    else merged.set(key, expiry ? { kind, count, expiresAt: expiry } : { kind, count });
  }
  return [...merged.values()].toSorted((a, b) => expiryMS(a) - expiryMS(b));
}

export function expiryMS(reset: HeldReset) {
  return reset.expiresAt ? Date.parse(reset.expiresAt) : Infinity;
}

export function heldCount(resets: Resets) {
  return resets.held.reduce((sum, reset) => sum + reset.count, 0);
}

export type Json = Readonly<Record<string, unknown>>;

export function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

export function num(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function str(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

export function text(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
