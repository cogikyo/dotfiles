import type { Plugin } from "@opencode/plugin";
import { usageProviders, type UsageProviderSpec } from "./providers.ts";
import { isPeriod } from "./rpc.ts";
import { expiryMS, heldCount, num, record, str, tally, type Json } from "./types.ts";
import type { Credential, HeldReset, ProviderAdapter, ProviderUsage, Resets, UsageWindow } from "./types.ts";

const { openai, openaiTrend } = usageProviders;
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const DETAIL_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const HOUR_SECONDS = 60 * 60;
const CODEX_METHODS = new Set(["chatgpt-browser", "chatgpt-headless"]);

type Group = {
  accounts: Map<string, string>;
  unresolved: boolean;
};
export type Account = { account: string; access: string };
type Login = Account | { account?: null; note: string };

export function codexAccount(credential: Credential | undefined): Login | undefined {
  if (!credential) return { note: "account unknown" };
  if (credential.type !== "oauth" || !CODEX_METHODS.has(credential.methodID)) return;
  const { access, metadata } = credential;
  const claim = accountIDFromToken(access)?.trim();
  const account = str(metadata?.accountID)?.trim() || claim;
  if (claim && account !== claim) return { note: "account mismatch" };
  return account && access ? { account, access } : { note: "account unknown" };
}

export const codexProvider = (label: string) => (label === openaiTrend.label ? openaiTrend : openai);

export function complete(id: string, windows: UsageWindow[]) {
  const labels = new Set<string>();
  for (const { label, period } of windows) {
    if (period !== undefined && (typeof period !== "number" || labelFromDuration(period / 1000) !== label))
      return false;
    labels.add(label);
  }
  return labels.has("W") && (id !== openaiTrend.id || labels.has("H"));
}

export function meteredLabel(label: string, feature: unknown) {
  const id = str(feature)?.trim().toLowerCase().replaceAll("-", "_");
  return id && id !== "codex" ? `${id}:${label}` : label;
}

export async function openaiUsage(integration: Plugin.Context["integration"]): Promise<ProviderAdapter[]> {
  const listedAt = Date.now();
  const response = await integration.get({ integrationID: openai.id }).catch(() => undefined);
  if (!response) return [openai, openaiTrend].map((spec) => adapter(spec, { note: "account unknown" }, listedAt));

  const cogikyo: Group = { accounts: new Map(), unresolved: false };
  const trend: Group = { accounts: new Map(), unresolved: false };
  const logins = await Promise.all(
    response.data.connections.map(async (connection) => {
      if (connection.type !== "credential" || connection.method !== "oauth") return;
      const group = codexProvider(connection.label) === openaiTrend ? trend : cogikyo;
      const credential = await integration.connection.resolve(connection).catch(() => undefined);
      const login = codexAccount(credential);
      if (login) return { group, login };
    }),
  );
  for (const item of logins) {
    if (!item) continue;
    const { group, login } = item;
    if ("note" in login) {
      if (group.accounts.size === 0) group.unresolved = true;
    } else if (!group.accounts.has(login.account)) group.accounts.set(login.account, login.access);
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
      const data = await readLimits(id, login, FETCH_TIMEOUT_MS, previous?.codex);
      if ("note" in data) return { id, label, windows: [], note: data.note };
      const { windows, codex, count, headers } = data;
      for (const window of windows) {
        if (window.usedPercent !== undefined && window.usedPercent > 100) window.usedPercent = 100;
      }
      return { id, label, windows, codex, resets: await resets(count, previous?.resets, headers) };
    },
  };
}

export async function readLimits(
  id: string,
  { access, account }: Account,
  timeout: number,
  previous?: ProviderUsage["codex"],
) {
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
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) return { note: `${response.status}` };

  const payload = record(await response.json());
  const rateLimit = record(payload?.rate_limit);
  if (!payload || !rateLimit) return { note: "no windows" };
  const windows = limits(rateLimit);
  if (!complete(id, windows)) return { note: "missing window" };
  const codex = billing(payload, rateLimit, windows, previous);
  const count = num(record(payload.rate_limit_reset_credits)?.available_count);
  return { windows, codex, count, headers };
}

function billing(payload: Json, rateLimit: Json, windows: UsageWindow[], previous?: ProviderUsage["codex"]) {
  const { balance: prior, blockedUntil: held } = previous ?? {};
  const additional = payload.additional_rate_limits ?? [];
  if (!Array.isArray(additional)) throw new Error("unknown Codex limits");
  const extra: UsageWindow[] = [];
  const balance = numeric(record(payload.credits)?.balance);
  let stopped = reached(payload) || reached(rateLimit) || falling(prior, balance);
  for (const [index, item] of additional.entries()) {
    const details = record(item) ?? {};
    const limit = record(details.rate_limit);
    if (!limit) continue;
    stopped ||= reached(limit);
    const feature = details.metered_feature ?? `A${index + 1}`;
    for (const window of limits(limit)) extra.push({ ...window, label: meteredLabel(window.label, feature) });
  }
  const blockedUntil = stopped ? nextReset([...windows, ...extra]) : held;
  return { balance: balance ?? prior, blockedUntil, extra };
}

function limits(limit: Json) {
  return [limit.primary_window, limit.secondary_window]
    .filter((window) => window != null)
    .map((window) => {
      const result = usageWindow(record(window), limit);
      if (result?.usedPercent === undefined) throw new Error("unknown Codex window");
      return result;
    });
}

export function numeric(value: unknown) {
  return num(typeof value === "string" && value.trim() ? Number(value) : value);
}

export function falling(previous?: number, balance?: number) {
  return previous !== undefined && balance !== undefined && balance < previous;
}

export function reached(data: Json) {
  return (
    data.limit_reached === true ||
    data.allowed === false ||
    !!data.rate_limit_reached_type ||
    record(data.spend_control)?.reached === true
  );
}

function nextReset(windows: UsageWindow[], now = Date.now()) {
  const times = windows.map((item) => Date.parse(item.resetAt ?? "")).filter((time) => time > now);
  return times.length ? Math.min(...times) : now + openai.staleAfterMS;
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
    return str(claims?.chatgpt_account_id) ?? str(record(claims?.["https://api.openai.com/auth"])?.chatgpt_account_id);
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

export function labelFromDuration(seconds: number | undefined) {
  if (seconds === undefined || seconds <= 0) return undefined;
  if (seconds === 5 * HOUR_SECONDS) return "H";
  if (seconds === 7 * 24 * HOUR_SECONDS) return "W";
  return `S${seconds}`;
}

function usedPercent(window: Json) {
  const used = num(window.used_percent);
  if (used !== undefined) return used >= 0 ? used : undefined;
  const remaining = num(window.remaining_percent);
  return remaining === undefined || remaining < 0 || remaining > 100 ? undefined : 100 - remaining;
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
