import type { Plugin } from "@opencode/plugin";
import { usageProviders, type UsageProviderSpec } from "./providers.ts";
import { isPeriod } from "./rpc.ts";
import { expiryMS, heldCount, normalizePercent, num, record, str, tally, type Json } from "./types.ts";
import type { HeldReset, ProviderAdapter, ProviderUsage, Resets, UsageWindow } from "./types.ts";

const { openai, openaiTrend } = usageProviders;
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const DETAIL_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const DAY_SECONDS = 24 * 60 * 60;
const WEEK_SECONDS = 7 * DAY_SECONDS;
const CODEX_METHODS = new Set(["chatgpt-browser", "chatgpt-headless"]);

type Group = {
  accounts: Map<string, string>;
  unresolved: boolean;
};
type Account = { account: string; access: string };
type Login = Account | { account?: null; note: string };

export async function openaiUsage(integration: Plugin.Context["integration"]): Promise<ProviderAdapter[]> {
  const listedAt = Date.now();
  const response = await integration.get({ integrationID: openai.id }).catch(() => undefined);
  if (!response) return [openai, openaiTrend].map((spec) => adapter(spec, { note: "account unknown" }, listedAt));

  const cogikyo: Group = { accounts: new Map(), unresolved: false };
  const trend: Group = { accounts: new Map(), unresolved: false };
  const logins = await Promise.all(
    response.data.connections.map(async (connection) => {
      if (connection.type !== "credential" || connection.method !== "oauth") return;
      const group = connection.label === openaiTrend.label ? trend : cogikyo;
      const credential = await integration.connection.resolve(connection).catch(() => undefined);
      if (!credential) return { group };
      if (credential.type !== "oauth" || !CODEX_METHODS.has(credential.methodID)) return;
      const { access, metadata } = credential;
      const account = str(metadata?.accountID)?.trim() || accountIDFromToken(access)?.trim();
      return { group, account, access };
    }),
  );
  for (const login of logins) {
    if (!login) continue;
    const { group, account, access } = login;
    if (!account || !access) {
      if (group.accounts.size === 0) group.unresolved = true;
    } else if (!group.accounts.has(account)) group.accounts.set(account, access);
  }
  return [adapter(openai, select(cogikyo), listedAt), adapter(openaiTrend, select(trend, cogikyo), listedAt)];
}

function select(group: Group, cogikyo?: Group): Login {
  if (group.accounts.size > 1) return { note: "ambiguous accounts" };
  if (group.unresolved) return { note: "account unknown" };
  const entry = group.accounts.entries().next().value;
  if (!entry) return { account: cogikyo ? null : undefined, note: "needs login" };
  const [account, access] = entry;
  if (cogikyo?.accounts.has(account)) return { note: "same account as Cogikyo" };
  return { account, access };
}

function adapter({ id, label, staleAfterMS }: UsageProviderSpec, login: Login, listedAt: number): ProviderAdapter {
  return {
    id,
    label,
    ...(login.account === null ? { account: null, absentAt: listedAt } : { account: login.account }),
    poll: {
      minFetchIntervalMS: 60_000,
      errorBackoffMS: 60_000,
      warnBackoffMS: 0,
      rateLimitBackoffMS: 10 * 60_000,
      staleAfterMS,
    },
    async load(previous) {
      if ("note" in login) return { id, label, windows: [], note: login.note, noteKind: "warn" };
      return { id, label, ...(await load(login, previous)) };
    },
  };
}

async function load({ access, account }: Account, previous?: ProviderUsage) {
  const headers = new Headers({
    Authorization: `Bearer ${access}`,
    "ChatGPT-Account-Id": account,
    Accept: "application/json",
    "User-Agent": "opencode-usage",
  });

  const response = await fetch(USAGE_URL, {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) return { windows: [], note: `${response.status}` };

  const payload = record(await response.json());
  const rateLimit = record(payload?.rate_limit);
  const windows = rateLimit
    ? [
        usageWindow(record(rateLimit.primary_window), rateLimit),
        usageWindow(record(rateLimit.secondary_window), rateLimit),
      ].filter((window) => window !== undefined)
    : [];

  if (windows.length === 0) return { windows, note: "no windows" };
  const count = num(record(payload?.rate_limit_reset_credits)?.available_count);
  return { windows, resets: await resets(count, previous?.resets, headers) };
}

async function resets(count: number | undefined, previous: Resets | undefined, headers: Headers, now = Date.now()) {
  if (count === undefined || !Number.isInteger(count) || count < 0) return undefined;
  if (count === 0) return { held: [], fetchedAt: now };
  const known = reusable(previous, count, now);
  if (known?.fetchedAt !== undefined && now - known.fetchedAt < DETAIL_MS) return known;
  const detail = await fetchCredits(headers);
  if (detail) return creditResets(count, detail, now);
  return known ?? { held: [{ kind: "full", count }] };
}

export function reusable(previous: Resets | undefined, count: number, now: number) {
  if (!previous || heldCount(previous) !== count) return undefined;
  return previous.held.every((reset) => expiryMS(reset) > now) ? previous : undefined;
}

async function fetchCredits(headers: Headers) {
  const response = await fetch(CREDITS_URL, {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }).catch(() => undefined);
  if (!response?.ok) return undefined;
  return record(await response.json().catch(() => undefined));
}

export function creditResets(count: number, detail: Json, now = Date.now()): Resets {
  const credits = Array.isArray(detail.credits) ? detail.credits : [];
  const listed = tally(
    credits
      .map((credit) => record(credit))
      .filter((credit) => credit?.status === "available")
      .map((credit): HeldReset => ({ kind: "full", count: 1, expiresAt: str(credit?.expires_at) })),
  );
  const held: HeldReset[] = [];
  let left = count;
  for (const reset of listed) {
    if (left === 0) break;
    const taken = Math.min(left, reset.count);
    held.push({ ...reset, count: taken });
    left -= taken;
  }
  if (left > 0) held.push({ kind: "full", count: left });
  return { held: tally(held), fetchedAt: now };
}

function accountIDFromToken(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;

  try {
    const claims = record(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
    return str(record(claims?.["https://api.openai.com/auth"])?.chatgpt_account_id);
  } catch {
    return undefined;
  }
}

function usageWindow(window: Json | undefined, fallback: Json): UsageWindow | undefined {
  if (!window) return undefined;

  const seconds = num(window.limit_window_seconds);
  const tag = labelFromDuration(seconds);
  if (!tag || seconds === undefined) return undefined;

  const used = usedPercent(window);
  const reset = resetAtFromWindow(window, fallback);
  if (used === undefined && !reset) return undefined;

  const period = seconds * 1000;
  return { label: tag, usedPercent: used, resetAt: reset, period: isPeriod(period) ? period : undefined };
}

function labelFromDuration(seconds: number | undefined) {
  if (seconds === undefined || seconds <= 0) return undefined;
  const isWeekly = seconds >= WEEK_SECONDS - DAY_SECONDS / 2 && seconds <= WEEK_SECONDS + DAY_SECONDS / 2;
  return isWeekly ? "W" : "H";
}

function usedPercent(window: Json) {
  const used = normalizePercent(num(window.used_percent));
  if (used !== undefined) return used;
  const remaining = normalizePercent(num(window.remaining_percent));
  return remaining === undefined ? undefined : 100 - remaining;
}

function resetAtFromWindow(window: Json, fallback: Json) {
  const absolute = resetAt(window.reset_at) ?? resetAt(fallback.reset_at);
  if (absolute) return absolute;

  const resetAfterSeconds = num(window.reset_after_seconds) ?? num(fallback.reset_after_seconds);
  if (resetAfterSeconds === undefined || resetAfterSeconds < 0) return undefined;
  return new Date(Date.now() + resetAfterSeconds * 1000).toISOString();
}

function resetAt(value: unknown) {
  if (typeof value === "string") {
    return Number.isNaN(new Date(value).getTime()) ? undefined : value;
  }
  const seconds = num(value);
  if (seconds === undefined) return undefined;

  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
