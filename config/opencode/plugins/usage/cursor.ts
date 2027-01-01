import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { usageProviders } from "./providers.ts";
import { num, record, str, tally, text, WEEK_MS } from "./types.ts";
import type { Period } from "./rpc.ts";
import type { HeldReset, ProviderAdapter, ProviderUsage, Resets, UsageWindow } from "./types.ts";

const { id, label, staleAfterMS } = usageProviders.cursor;
const origin = "https://api2.cursor.sh";
const timeoutMS = 15_000;
const keyFile = path.join(os.homedir(), ".local", "share", "dotfiles", "cursor-api-key");

type Session = { token: string; teams?: string[] };
let session: Session | undefined;

export const cursorUsage: ProviderAdapter = {
  id,
  label,
  placeholders: ["C", "O", "G"],
  poll: {
    minFetchIntervalMS: 60_000,
    errorBackoffMS: 60_000,
    warnBackoffMS: 0,
    rateLimitBackoffMS: 10 * 60_000,
    staleAfterMS,
  },
  load,
};

async function load(): Promise<ProviderUsage> {
  const key = await fs.readFile(keyFile, "utf8").then(
    (content) => content.trim(),
    () => "",
  );
  if (!key) return note("no auth", "warn");

  if (!session) {
    const access = await exchange(key);
    if (typeof access !== "string") return access;
    session = { token: access };
  }

  const [usage, resets] = await Promise.all([loadUsage(session.token), banked(session)]);
  return { ...usage, resets };
}

async function loadUsage(token: string): Promise<ProviderUsage> {
  const [plan, grok] = await Promise.all([
    post("/aiserver.v1.DashboardService/GetCurrentPeriodUsage", token),
    post("/aiserver.v1.DashboardService/GetSandUsageStatus", token),
  ]);
  if (!plan) return note("request failed");
  if (plan.status === 401) session = undefined;
  if (!plan.ok) return note(`${plan.status}`);

  const windows = await parse(plan, grok);
  return windows.length ? { id, label, windows } : note("no windows");
}

async function list(response: Response | undefined, field: string): Promise<unknown[] | undefined> {
  if (!response?.ok) return undefined;
  const data = record(await response.json().catch(() => undefined));
  if (!data) return undefined;
  if (!Object.keys(data).length) return [];
  return Array.isArray(data[field]) ? data[field] : undefined;
}

function itemID(value: unknown) {
  return Number.isSafeInteger(value) ? String(value) : text(value);
}

async function banked(account: Session): Promise<Resets> {
  const unread = { held: [], note: "unread: unavailable" };
  const signal = AbortSignal.timeout(timeoutMS);
  if (!account.teams) {
    const teams = await list(await post("/aiserver.v1.DashboardService/GetTeams", account.token, signal), "teams");
    if (!teams) return unread;
    const ids = teams.map((team) => itemID(record(team)?.id));
    if (!ids.every((team) => team !== undefined)) return unread;
    account.teams = ids;
  }
  if (account.teams.length > 1) return unread;
  const response = await post(
    "/aiserver.v1.DashboardService/ListSandBankedResets",
    account.token,
    signal,
    account.teams[0],
  );
  const resets = await list(response, "resets");
  if (!resets) return unread;
  const held: HeldReset[] = [];
  for (const item of resets) {
    const reset = record(item);
    if (!reset || !itemID(reset.id) || !time(reset.createdAt)) return unread;
    const expiresAt = time(reset.expiresAt);
    if (reset.expiresAt !== undefined && !expiresAt) return unread;
    held.push({ kind: "full", count: 1, expiresAt });
  }
  return { held: tally(held), fetchedAt: Date.now() };
}

async function exchange(key: string): Promise<string | ProviderUsage> {
  const response = await post("/auth/exchange_user_api_key", key);
  if (!response) return note("request failed");
  if (response.status === 401 || response.status === 403) return note("invalid key");
  if (!response.ok) return note(`${response.status}`);
  return str(record(await response.json().catch(() => undefined))?.accessToken) ?? note("invalid token");
}

async function parse(plan: Response, grok: Response | undefined) {
  const usage = record(await plan.json().catch(() => undefined));
  const quota = record(usage?.planUsage);
  const cycleEnd = time(usage?.billingCycleEnd);
  const bot = grok?.ok ? record(await grok.json().catch(() => undefined)) : undefined;
  return [
    window("C", "month", num(quota?.autoPercentUsed), cycleEnd),
    window("O", "month", num(quota?.apiPercentUsed), cycleEnd),
    window("G", WEEK_MS, num(bot?.usagePercent), time(bot?.nextResetTimestampUtc)),
  ].filter((item) => item !== undefined);
}

function post(route: string, bearer: string, signal = AbortSignal.timeout(timeoutMS), team?: string) {
  return fetch(`${origin}${route}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "opencode-usage",
      ...(team ? { "x-cursor-team-id": team } : {}),
    },
    body: "{}",
    redirect: "error",
    signal,
  }).catch(() => undefined);
}

function window(
  tag: string,
  period: Period,
  percent: number | undefined,
  resetAt: string | undefined,
): UsageWindow | undefined {
  if (percent === undefined) return undefined;
  const used = Math.max(0, Math.min(100, percent));
  return { label: tag, usedPercent: used > 0 && used < 1 ? 1 : used, resetAt, period };
}

function time(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const date = new Date(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function note(message: string, noteKind: ProviderUsage["noteKind"] = "error"): ProviderUsage {
  return { id, label, windows: [], note: message, noteKind };
}
