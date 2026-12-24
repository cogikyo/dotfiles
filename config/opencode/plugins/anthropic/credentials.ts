import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";

const tokenURL = "https://platform.claude.com/v1/oauth/token";
const clientID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const lockDir = path.join(os.homedir(), ".local", "share", "opencode");
const lockTTL = 120_000;
const margin = 60_000;
const early = 60 * 60_000;
const recoveryCooldown = 15 * 60_000;
const execFileAsync = promisify(execFile);
const terminalErrors = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "unsupported_grant_type"]);

export type Token = { accessToken: string; refreshToken: string; expiresAt: number; scopes?: string[] };
export type Failure = "transient" | "login" | "shell";

type Exchange = { token: Token } | { failure: Failure; detail: string; retryAfter?: number };

const shelled = () => Boolean(process.env.OPENCODE_SESSION_ID);

const fresh = (token: Token, rejected?: string) =>
  token.accessToken !== rejected && token.expiresAt > Date.now() + margin;

function acquire(file: string) {
  const id = randomUUID();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return undefined;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), id }));
      closeSync(fd);
      return {
        release() {
          try {
            if (readFileSync(file, "utf8").includes(id)) unlinkSync(file);
          } catch {}
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
    }
    try {
      if (Date.now() - statSync(file).mtimeMs <= lockTTL) return undefined;
      unlinkSync(file);
    } catch {}
  }
  return undefined;
}

async function exchange({ refreshToken, scopes }: Token): Promise<Exchange> {
  try {
    const response = await fetch(tokenURL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: clientID,
        refresh_token: refreshToken,
        scope: scopes?.join(" "),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok && typeof data.access_token === "string") {
      const now = Date.now();
      const expiresAt =
        typeof data.expires_at === "number" && data.expires_at > now
          ? data.expires_at
          : now + (data.expires_in ?? 36_000) * 1000;
      return {
        token: {
          accessToken: data.access_token,
          refreshToken: data.refresh_token ?? refreshToken,
          expiresAt: Math.trunc(expiresAt),
        },
      };
    }
    const code = typeof data.error === "string" ? data.error : data.error?.type;
    const detail = typeof code === "string" ? `HTTP ${response.status} ${code}` : `HTTP ${response.status}`;
    if (terminalErrors.has(code)) return { failure: "login", detail };
    const seconds = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
    return { failure: "transient", detail, retryAfter: seconds > 0 ? seconds * 1000 : undefined };
  } catch (error) {
    return { failure: "transient", detail: String(error) };
  }
}

export class Credentials {
  private token?: Token;
  private dead?: string;
  private inflight?: Promise<Token | Failure>;
  private cooldown = { until: 0, count: 0 };
  private readonly file: string;
  private readonly lock: string;
  private readonly recovery: string;

  constructor(
    private readonly configDir: string,
    private readonly log: (effect: Effect.Effect<void>) => void,
  ) {
    this.file = path.join(configDir, ".credentials.json");
    const digest = createHash("sha256").update(`file:${configDir}`).digest("hex").slice(0, 16);
    this.lock = path.join(lockDir, `claude-auth-refresh-${digest}.lock`);
    this.recovery = path.join(lockDir, `claude-auth-recovery-${digest}`);
  }

  async get(): Promise<Token | Failure> {
    return this.token && fresh(this.token) ? this.token : this.renew();
  }

  async renew(rejected?: string): Promise<Token | Failure> {
    const stored = this.read();
    if (!stored) return shelled() ? "shell" : "login";
    if (fresh(stored, rejected)) return (this.token = stored);
    this.inflight ??= this.refresh(stored.accessToken, rejected !== undefined).finally(
      () => (this.inflight = undefined),
    );
    return this.inflight;
  }

  async renewEarly() {
    const stored = this.read();
    if (!stored || stored.expiresAt > Date.now() + early) return;
    this.inflight ??= this.refresh(stored.accessToken).finally(() => (this.inflight = undefined));
    await this.inflight;
  }

  private read(): Token | undefined {
    if (shelled()) {
      this.log(Effect.logWarning("anthropic: credentials are not read inside an agent shell", { file: this.file }));
      return undefined;
    }
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      const entry = data.claudeAiOauth ?? data;
      if (typeof entry.accessToken !== "string" || typeof entry.refreshToken !== "string") return undefined;
      if (typeof entry.expiresAt !== "number") return undefined;
      return {
        accessToken: entry.accessToken,
        refreshToken: entry.refreshToken,
        expiresAt: Math.trunc(entry.expiresAt),
        scopes:
          Array.isArray(entry.scopes) && entry.scopes.every((scope: unknown) => typeof scope === "string")
            ? entry.scopes
            : undefined,
      };
    } catch {
      return undefined;
    }
  }

  private adopt(stale: string) {
    const stored = this.read();
    if (!stored || !fresh(stored, stale)) return undefined;
    this.cooldown = { until: 0, count: 0 };
    return (this.token = stored);
  }

  private async refresh(stale: string, rejected = false): Promise<Token | Failure> {
    if (Date.now() < this.cooldown.until) return this.adopt(stale) ?? "transient";
    const lock = acquire(this.lock);
    if (!lock) {
      for (let waited = 0; waited < 5_000; waited += 250) {
        const adopted = this.adopt(stale);
        if (adopted) return adopted;
        await Bun.sleep(250);
      }
      return "transient";
    }
    try {
      const current = this.read();
      if (!current) return "login";
      if (fresh(current, stale)) return (this.token = current);
      if (current.refreshToken === this.dead) return (await this.recover(current, rejected)) ?? "login";
      const result = await exchange(current);
      if ("token" in result) {
        this.cooldown = { until: 0, count: 0 };
        this.write(result.token, current.accessToken);
        this.log(Effect.logInfo("anthropic: token refreshed", { file: this.file }));
        return (this.token = result.token);
      }
      this.log(
        Effect.logWarning("anthropic: token refresh failed", {
          file: this.file,
          failure: result.failure,
          detail: result.detail,
        }),
      );
      if (result.failure === "login") this.dead = current.refreshToken;
      else this.backoff(result.retryAfter);
      return this.adopt(stale) ?? (await this.recover(current, rejected)) ?? result.failure;
    } finally {
      lock.release();
    }
  }

  private async recover(current: Token, rejected: boolean) {
    if (!rejected && fresh(current)) return undefined;
    try {
      if (Date.now() - statSync(this.recovery).mtimeMs < recoveryCooldown) return undefined;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
        this.log(Effect.logWarning("anthropic: CLI recovery cooldown unreadable", { file: this.recovery }));
        return undefined;
      }
    }
    try {
      // The refresh lock serializes this marker update, and failed CLI attempts also consume the shared cooldown.
      writeFileSync(this.recovery, "", { mode: 0o600 });
      const cwd = path.join(os.tmpdir(), "opencode");
      mkdirSync(cwd, { recursive: true });
      const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: this.configDir };
      for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[key];
      this.log(Effect.logInfo("anthropic: CLI recovery started", { file: this.file }));
      await execFileAsync(
        "claude",
        [
          "-p",
          "Reply only OK.",
          "--model",
          "haiku",
          "--max-turns",
          "1",
          "--tools",
          "",
          "--disable-slash-commands",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--setting-sources",
          "",
          "--no-session-persistence",
        ],
        { cwd, env, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 16_384 },
      );
    } catch {
      this.log(Effect.logWarning("anthropic: CLI recovery failed", { file: this.file }));
    }
    const adopted = this.adopt(current.accessToken);
    if (adopted) {
      this.dead = undefined;
      this.log(Effect.logInfo("anthropic: credentials recovered by CLI", { file: this.file }));
    }
    return adopted;
  }

  private backoff(retryAfter?: number) {
    const count = this.cooldown.count + 1;
    const scheduled = Math.min(60_000, 15_000 * 2 ** (count - 1)) * (0.5 + Math.random() * 0.5);
    this.cooldown = { until: Date.now() + Math.min(60_000, retryAfter ?? scheduled), count };
  }

  private write(token: Token, prior: string) {
    let temp = "";
    try {
      const target = realpathSync(this.file);
      temp = `${target}.${process.pid}.tmp`;
      const data = JSON.parse(readFileSync(target, "utf8"));
      const entry = data.claudeAiOauth ?? data;
      if (entry.accessToken !== prior) return;
      Object.assign(entry, token);
      const mode = statSync(target).mode & 0o777;
      writeFileSync(temp, JSON.stringify(data), { mode });
      chmodSync(temp, mode);
      renameSync(temp, target);
    } catch (error) {
      try {
        if (temp) unlinkSync(temp);
      } catch {}
      this.log(Effect.logWarning("anthropic: refreshed token not written", { file: this.file, error: String(error) }));
    }
  }
}
