import { claudeAccounts } from "../anthropic/accounts.ts";
import {
  inspectClaudeAccounts,
  isOAuthNotAllowed,
  recordOAuthBlocked,
  type ClaudeCredentials,
  type InspectOptions,
} from "../anthropic/inactive.ts";
import { usageProviders, type UsageProviderSpec } from "./providers.ts";
import { run } from "./run.ts";
import { HOUR_MS, normalizePercent, num, record, str, tally, text, WEEK_MS, type Json } from "./types.ts";
import type { HeldReset, ProviderAdapter, ProviderUsage, Resets, UsageWindow } from "./types.ts";

const FETCH_TIMEOUT_MS = 15_000;
const HOURLY = "H";
const WEEKLY = "W";
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const CLI_VERSION = /^(\d+\.\d+\.\d+)\b/;
const FALLBACK_VERSION = "2.1.335";

export const anthropicUsage = createAnthropicUsage(usageProviders.anthropic, claudeAccounts.trend.configDir);
export const anthropicPersonalUsage = createAnthropicUsage(
  usageProviders.anthropicPersonal,
  claudeAccounts.cogikyo.configDir,
);
export const anthropicCullynUsage = createAnthropicUsage(
  usageProviders.anthropicCullyn,
  claudeAccounts.cullyn.configDir,
);

type AnthropicUsageDeps = {
  inspect?: InspectOptions;
  fetch?: typeof fetch;
  cliVersion?: () => Promise<string>;
};

export function createAnthropicUsage(
  { id, label, staleAfterMS }: UsageProviderSpec,
  configDir: string,
  deps: AnthropicUsageDeps = {},
): ProviderAdapter {
  const doFetch = deps.fetch ?? fetch;
  const getVersion = deps.cliVersion ?? cliVersion;

  return {
    id,
    label,
    poll: {
      minFetchIntervalMS: 5 * 60_000,
      errorBackoffMS: 5 * 60_000,
      warnBackoffMS: 0,
      rateLimitBackoffMS: 60 * 60_000,
      staleAfterMS,
    },
    load,
  };

  async function load(): Promise<ProviderUsage> {
    const states = await inspectClaudeAccounts(deps.inspect);
    const state = states.get(id);
    if (!state || !state.active) return inactiveUsage();
    if (isExpired(state.credentials.expiresAt)) return usage([], "expired");
    return fetchUsage(state.credentials);
  }

  function usage(windows: UsageWindow[], note?: string): ProviderUsage {
    return { id, label, windows, note };
  }

  function inactiveUsage(): ProviderUsage {
    return { id, label, windows: [], note: "inactive", noteKind: "info" };
  }

  async function fetchUsage(credentials: ClaudeCredentials): Promise<ProviderUsage> {
    const response = await doFetch(USAGE_URL, {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": `claude-cli/${await getVersion()} (external, cli)`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      if (isOAuthNotAllowed(body)) {
        await recordOAuthBlocked(id, configDir, credentials.accessToken);
        return inactiveUsage();
      }
      return usage([], `${response.status}`);
    }

    const payload = record(await response.json()) ?? {};
    const windows = usageWindows(payload);
    if (windows.length === 0) return usage([], "no windows");
    return { ...usage(windows), resets: heldResets(record(payload.cedar_ember)) };
  }
}

let version: Promise<string> | undefined;

function cliVersion() {
  version ??= run(["claude", "--version"], {
    ...process.env,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  }).then(
    ({ output, code }) => (code === 0 && CLI_VERSION.exec(output)?.[1]) || FALLBACK_VERSION,
    () => FALLBACK_VERSION,
  );
  return version;
}

export function usageWindows(payload: Json): UsageWindow[] {
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  return [
    usageWindow(HOURLY, 5 * HOUR_MS, record(payload.five_hour)),
    usageWindow(WEEKLY, WEEK_MS, record(payload.seven_day)),
    ...limits.map((limit) => scopedWindow(record(limit))),
  ].filter((window) => window !== undefined);
}

export function heldResets(block: Json | undefined, now = Date.now()): Resets {
  if (!block) return { held: [], note: "unread: missing" };
  if (block.eligible !== true) {
    return block.ineligible_reason === "surface" ? { held: [], note: "unread: surface" } : { held: [], fetchedAt: now };
  }
  const grants = Array.isArray(block.grants) ? block.grants : [];
  return {
    held: tally(grants.map((grant) => heldGrant(record(grant))).filter((held) => held !== undefined)),
    fetchedAt: now,
  };
}

function heldGrant(grant: Json | undefined): HeldReset | undefined {
  const left = num(grant?.resets_left);
  if (!grant || grant.paused === true || left === undefined || left <= 0) return undefined;
  return { kind: grant.gives_back_weekly === true ? "fable" : "full", count: left, expiresAt: str(grant.ends_at) };
}

function isExpired(expiresAt: string | number | undefined) {
  const ms = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt ?? "");
  return !Number.isFinite(ms) || Date.now() >= ms;
}

function usageWindow(tag: string, period: number, window: Json | undefined): UsageWindow | undefined {
  const usedPercent = normalizePercent(num(window?.utilization));
  if (usedPercent === undefined) return undefined;
  return { label: tag, usedPercent, resetAt: str(window?.resets_at), period };
}

function scopedLabel(displayName: string) {
  const word = displayName
    .trim()
    .split(/\s+/)
    .find((part) => part.toLowerCase() !== "claude");
  const first = Array.from(word ?? "")[0];
  return first?.toUpperCase();
}

function scopedWindow(limit: Json | undefined): UsageWindow | undefined {
  if (limit?.kind !== "weekly_scoped" || limit.group !== "weekly") return undefined;

  const displayName = text(record(record(limit.scope)?.model)?.display_name);
  if (displayName === undefined) return undefined;

  const tag = scopedLabel(displayName);
  if (!tag) return undefined;

  const usedPercent = normalizePercent(num(limit.percent));
  if (usedPercent === undefined) return undefined;

  return { label: tag, usedPercent, resetAt: str(limit.resets_at), period: WEEK_MS };
}
