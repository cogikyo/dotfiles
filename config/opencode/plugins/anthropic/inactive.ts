import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { cacheDir, writeJSON } from "../usage/cache.ts";
import { claudeAccounts } from "./accounts.ts";

const execFileAsync = promisify(execFile);
const ORG_TIMEOUT_MS = 5_000;
const ORG_RETRY_MS = 60_000;
const ORG_MAX_BUFFER = 64 * 1024;

export const OAUTH_NOT_ALLOWED = /oauth authentication is currently not allowed/iu;

export type ClaudeAccountSpec = { readonly id: string; readonly configDir: string };

export type ClaudeCredentials = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string | number;
  mtimeMs: number;
  size: number;
};

export type InactiveReason = "signed_out" | "oauth_blocked" | "duplicate_org";

export type ClaudeAccountState =
  | { id: string; active: true; credentials: ClaudeCredentials; orgId?: string }
  | { id: string; active: false; reason: InactiveReason; credentials?: ClaudeCredentials; orgId?: string };

export type OrgResolver = (configDir: string) => Promise<string | undefined>;

export type InspectOptions = {
  accounts?: readonly ClaudeAccountSpec[];
  readOrgId?: OrgResolver;
  now?: number;
};

type OrgMemoryEntry = { stamp: string; orgId?: string; failedAt?: number };

const ORG_MEMORY = Symbol.for("opencode.anthropic.orgMemory");
const ORG_INFLIGHT = Symbol.for("opencode.anthropic.orgInflight");
const host = globalThis as typeof globalThis & {
  [ORG_MEMORY]?: Map<string, OrgMemoryEntry>;
  [ORG_INFLIGHT]?: Map<string, Promise<string | undefined>>;
};
const orgMemory = (host[ORG_MEMORY] ??= new Map());
const orgInflight = (host[ORG_INFLIGHT] ??= new Map());

export function isOAuthNotAllowed(text: string): boolean {
  return OAUTH_NOT_ALLOWED.test(text);
}

export function credentialDigest(creds: { refreshToken?: string; accessToken?: string }): string | undefined {
  const material = creds.refreshToken || creds.accessToken;
  if (!material) return undefined;
  return createHash("sha256").update(material).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseCredentials(raw: string): Omit<ClaudeCredentials, "mtimeMs" | "size"> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const root = asRecord(parsed);
  if (!root) return undefined;
  const oauth = asRecord(root.claudeAiOauth) ?? root;
  const accessToken =
    typeof oauth.accessToken === "string" && oauth.accessToken.length > 0 ? oauth.accessToken : undefined;
  if (!accessToken) return undefined;
  const refreshToken =
    typeof oauth.refreshToken === "string" && oauth.refreshToken.length > 0 ? oauth.refreshToken : undefined;
  const expiresAt =
    typeof oauth.expiresAt === "string" || (typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt))
      ? oauth.expiresAt
      : undefined;
  return { accessToken, refreshToken, expiresAt };
}

export async function readClaudeCredentials(configDir: string): Promise<ClaudeCredentials | undefined> {
  const file = path.join(configDir, ".credentials.json");
  try {
    const [raw, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
    const parsed = parseCredentials(raw);
    if (!parsed) return undefined;
    return { ...parsed, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

function oauthBlockedPath(accountID: string) {
  return path.join(cacheDir(), "oauth-blocked", `${accountID}.json`);
}

export async function recordOAuthBlocked(
  accountID: string,
  configDir: string,
  rejectedAccessToken: string,
): Promise<void> {
  if (!rejectedAccessToken) return;
  const creds = await readClaudeCredentials(configDir);
  if (!creds || creds.accessToken !== rejectedAccessToken) return;
  const digest = credentialDigest(creds);
  if (!digest) return;
  await writeJSON(oauthBlockedPath(accountID), { digest }).catch(() => undefined);
}

export async function isOAuthBlocked(
  accountID: string,
  creds: { refreshToken?: string; accessToken?: string },
): Promise<boolean> {
  const digest = credentialDigest(creds);
  if (!digest) return false;
  try {
    const parsed = asRecord(JSON.parse(await fs.readFile(oauthBlockedPath(accountID), "utf8")));
    return parsed?.digest === digest;
  } catch {
    return false;
  }
}

export async function readOrgIdFromCli(configDir: string): Promise<string | undefined> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    BROWSER: "false",
    TERM: "xterm-256color",
    SSH_CONNECTION: "127.0.0.1 50000 127.0.0.1 22",
  };
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[key];
  try {
    const { stdout } = await execFileAsync("claude", ["auth", "status", "--json"], {
      env,
      encoding: "utf8",
      timeout: ORG_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: ORG_MAX_BUFFER,
    });
    const parsed = asRecord(JSON.parse(stdout.trim()));
    if (!parsed || parsed.loggedIn !== true || typeof parsed.orgId !== "string") return undefined;
    const orgId = parsed.orgId.trim();
    return orgId.length > 0 ? orgId : undefined;
  } catch {
    return undefined;
  }
}

async function fileStamp(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

async function resolveOrgId(
  accountID: string,
  configDir: string,
  creds: Pick<ClaudeCredentials, "mtimeMs" | "size">,
  readOrgId: OrgResolver,
  now: number,
): Promise<string | undefined> {
  const claudeStamp = await fileStamp(path.join(configDir, ".claude.json"));
  const stamp = `${creds.mtimeMs}:${creds.size}|${claudeStamp}`;
  const memKey = `${accountID}\0${configDir}`;
  const cached = orgMemory.get(memKey);
  if (cached && cached.stamp === stamp) {
    if (cached.orgId) return cached.orgId;
    if (cached.failedAt !== undefined && now - cached.failedAt < ORG_RETRY_MS) return undefined;
  }

  const flightKey = `${memKey}\0${stamp}`;
  const pending = orgInflight.get(flightKey);
  if (pending) return pending;

  const task = (async () => {
    const orgId = await readOrgId(configDir).catch(() => undefined);
    if (orgId) {
      orgMemory.set(memKey, { stamp, orgId });
      return orgId;
    }
    orgMemory.set(memKey, { stamp, failedAt: now });
    return undefined;
  })().finally(() => {
    if (orgInflight.get(flightKey) === task) orgInflight.delete(flightKey);
  });

  orgInflight.set(flightKey, task);
  return task;
}

const canonicalAccounts: readonly ClaudeAccountSpec[] = Object.values(claudeAccounts);

export async function inspectClaudeAccounts(options: InspectOptions = {}): Promise<Map<string, ClaudeAccountState>> {
  const accounts = options.accounts ?? canonicalAccounts;
  const readOrgId = options.readOrgId ?? readOrgIdFromCli;
  const now = options.now ?? Date.now();

  const entries = await Promise.all(
    accounts.map(async (account) => {
      const credentials = await readClaudeCredentials(account.configDir);
      if (!credentials) return { account, credentials: undefined, blocked: false, orgId: undefined };
      const [blocked, orgId] = await Promise.all([
        isOAuthBlocked(account.id, credentials),
        resolveOrgId(account.id, account.configDir, credentials, readOrgId, now),
      ]);
      return { account, credentials, blocked, orgId };
    }),
  );

  const seenOrgs = new Set<string>();
  const states = new Map<string, ClaudeAccountState>();

  for (const { account, credentials, blocked, orgId } of entries) {
    if (!credentials) {
      states.set(account.id, { id: account.id, active: false, reason: "signed_out" });
      continue;
    }
    if (blocked) {
      if (orgId) seenOrgs.add(orgId);
      states.set(account.id, { id: account.id, active: false, reason: "oauth_blocked", credentials, orgId });
      continue;
    }
    if (orgId && seenOrgs.has(orgId)) {
      states.set(account.id, { id: account.id, active: false, reason: "duplicate_org", credentials, orgId });
      continue;
    }
    if (orgId) seenOrgs.add(orgId);
    states.set(account.id, { id: account.id, active: true, credentials, orgId });
  }

  return states;
}
