import type { Plugin } from "@opencode/plugin";
import { usageProviders } from "./providers.ts";
import { isPeriod } from "./rpc.ts";
import { expiryMS, heldCount, num, record, str, tally, type Json } from "./types.ts";
import type { Billing, Codex, Credential, HeldReset, ProviderAdapter, Resets, UsageWindow } from "./types.ts";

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
export type Spec = typeof openai | typeof openaiTrend;
type Login = Account | { account?: null; note: string };
type Report = (spec: Spec, login: Account, data: Awaited<ReturnType<typeof readLimits>>) => void;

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

export function complete(spec: Spec, windows: UsageWindow[], primary: boolean) {
  const labels = new Set<string>();
  for (const { label, period } of windows) {
    if (period !== undefined && (typeof period !== "number" || labelFromDuration(period / 1000) !== label))
      return false;
    labels.add(label);
  }
  return (primary || !spec.protected) && spec.required.every((label) => labels.has(label));
}

export function protectedLogin(spec: Spec, { credits, seatBlocked }: Billing) {
  return spec.protected || credits === "unlimited" || (credits === "available" && !seatBlocked);
}

export function meteredLabel(label: string, feature: unknown) {
  const id = str(feature)?.trim().toLowerCase().replaceAll("-", "_");
  return id && id !== "codex" ? `${id}:${label}` : label;
}

export async function openaiUsage(
  integration: Plugin.Context["integration"],
  report?: Report,
): Promise<ProviderAdapter[]> {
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
  return [
    adapter(openai, select(cogikyo), listedAt, report),
    adapter(openaiTrend, select(trend, cogikyo), listedAt, report),
  ];
}

function select(group: Group, cogikyo?: Group): Login {
  if (group.accounts.size > 1) return { note: "ambiguous accounts" };
  if (group.unresolved) return { note: "account unknown" };
  const entry = group.accounts.entries().next().value;
  if (!entry) return { account: null, note: "needs login" };
  const [account, access] = entry;
  if (cogikyo?.accounts.has(account)) return { note: "same account as Cogikyo" };
  return { account, access };
}

function adapter(spec: Spec, login: Login, listedAt: number, report?: Report): ProviderAdapter {
  const { id, label, staleAfterMS } = spec;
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
      const data = await readLimits(spec, login, FETCH_TIMEOUT_MS, previous?.codex);
      report?.(spec, login, data);
      if ("note" in data) return { id, label, windows: [], note: data.note };
      const { windows, codex, count, headers } = data;
      if (!data.usable) return { id, label, windows: [], note: "missing window" };
      for (const window of windows) {
        if (window.usedPercent !== undefined && window.usedPercent > 100) window.usedPercent = 100;
      }
      return { id, label, windows, codex, resets: await resets(count, previous?.resets, headers) };
    },
  };
}

const clock = Symbol.for("opencode.openai.sample");
const host = globalThis as typeof globalThis & { [clock]?: number };

export function sampleTime(after = 0) {
  const now = Date.now();
  const previous = host[clock] ?? 0;
  const last = Math.floor(previous) === now ? Math.max(previous, after) : after;
  return (host[clock] = Math.floor(last) === now ? Math.min(last + 0.001, now + 0.999) : now);
}

export async function readLimits(spec: Spec, login: Account, timeout: number, previous?: Codex) {
  const sampledAt = sampleTime();
  const signal = AbortSignal.timeout(timeout);
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const data = await Promise.race([fetchLimits(spec, login, signal), expired]).catch(() => ({ note: "unavailable" }));
  if (!("windows" in data)) return { note: data.note, sampledAt };
  data.codex.sampledAt = sampledAt;
  if (previous?.balance !== undefined) data.codex.balance ??= previous.balance;
  return { ...data, sampledAt };
}

async function fetchLimits(spec: Spec, { access, account }: Account, signal: AbortSignal) {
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
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return { note: `${response.status}` };
  }

  const payload = record(await response.json());
  if (!payload) return { note: "no windows" };
  const data = reading(spec, payload, response.headers.has("x-codex-rate-limit-reached-type"));
  const count = num(record(payload.rate_limit_reset_credits)?.available_count);
  return { ...data, count, headers };
}

export function billing(data: Json): Billing {
  const credits = record(data.credits);
  const control = record(data.spend_control);
  const result = control ? seatUsage(control) : {};
  const balance = numeric(credits?.balance);
  if (balance !== undefined) result.balance = balance;
  if (credits?.unlimited === true) result.credits = "unlimited";
  else if (credits?.has_credits === true) result.credits = "available";
  else if (credits?.has_credits === false) result.credits = "none";
  return result;
}

function seatUsage(control: Json): Billing {
  const seat = record(control.individual_limit);
  const spent = numeric(seat?.used);
  const limit = numeric(seat?.limit);
  const seatBlocked =
    control.reached === true ||
    (numeric(seat?.remaining) ?? Infinity) <= 0 ||
    (limit !== undefined && (spent ?? 0) >= limit);
  return spent === undefined ? { seatBlocked } : { spent, seatBlocked };
}

function reading(spec: Spec, payload: Json, reachedHeader: boolean) {
  const primary = record(payload.rate_limit) ?? {};
  const extra = metered(payload.additional_rate_limits ?? []);
  const codex: Codex = { ...billing(payload), extra: extra.windows };
  const { windows, valid } = limits(primary);
  const slot = primary.primary_window != null;
  const usable = valid && extra.valid && complete(spec, windows, slot);
  if (usable) {
    codex.credits ??= "none";
    codex.seatBlocked ??= false;
  }
  codex.blocked = reachedHeader || reached(payload) || reached(primary) || extra.stopped;
  return { windows, codex, usable, primary: slot };
}

function metered(additional: unknown) {
  const windows: UsageWindow[] = [];
  let stopped = false;
  let valid = true;
  if (!Array.isArray(additional)) return { windows, stopped, valid: false };
  for (const [index, item] of additional.entries()) {
    const details = record(item) ?? {};
    const limit = record(details.rate_limit);
    if (!limit) continue;
    stopped ||= reached(limit);
    const feature = details.metered_feature ?? `A${index + 1}`;
    const extra = limits(limit);
    valid &&= extra.valid;
    for (const window of extra.windows) windows.push({ ...window, label: meteredLabel(window.label, feature) });
  }
  return { windows, stopped, valid };
}

function limits(limit: Json) {
  const windows: UsageWindow[] = [];
  let valid = true;
  for (const item of [limit.primary_window, limit.secondary_window]) {
    if (item == null) continue;
    const window = usageWindow(record(item), limit);
    if (window?.usedPercent === undefined) valid = false;
    else windows.push(window);
  }
  return { windows, valid };
}

export function numeric(value: unknown) {
  return num(typeof value === "string" && value.trim() ? Number(value) : value);
}

export function falling(previous?: number, current?: number) {
  return previous !== undefined && current !== undefined && current < previous;
}

export function reached(data: Json) {
  return (
    data.limit_reached === true ||
    data.allowed === false ||
    !!data.rate_limit_reached_type ||
    record(data.spend_control)?.reached === true
  );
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
