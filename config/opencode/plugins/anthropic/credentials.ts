import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { isOAuthNotAllowed } from "./inactive.ts";

const lockDir = path.join(os.homedir(), ".local", "share", "opencode");
const lockTTL = 120_000;
const margin = 60_000;
const early = 4.5 * 60_000;
const recoveryCooldown = 15 * 60_000;
const quick = 2 * 60_000;
const execFileAsync = promisify(execFile);
const terminal =
  /invalid_grant|account_on_hold|not logged in|please run \/login|claude auth login|oauth.*revoked|refresh token.*(invalid|expired|revoked)/iu;

export type Token = { accessToken: string; refreshToken: string; expiresAt: number };
export type Failure = "transient" | "login" | "shell";
export const refreshLimited = "Claude token refresh is rate-limited; retry shortly.";
export const loginRequired = ": Claude credentials are unavailable or expired. Run ";
type Account = { id: string; configDir: string };
type Log = (effect: Effect.Effect<void>) => void;
type Recovery = (event: Account & { at: number }) => void;
type Exec = (
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
) => Promise<{
  stdout: string;
  stderr: string;
}>;
type Options = { exec?: Exec; lockDir?: string; now?: () => number };
type Output = { stdout?: string; stderr?: string; code?: string | number; signal?: string; killed?: boolean };

const recovered = Symbol.for("opencode.anthropic.recovered");
const readers = Symbol.for("opencode.anthropic.readers");
const host = globalThis as typeof globalThis & {
  [recovered]?: Set<Recovery>;
  [readers]?: Map<string, Set<() => boolean>>;
};
const listeners = (host[recovered] ??= new Set());
const active = (host[readers] ??= new Map());

export function onRecovery(listener: Recovery) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function ready(id: string) {
  const checks = active.get(id);
  return !!checks && !![...checks].at(-1)?.();
}

const shelled = () => Boolean(process.env.OPENCODE_SESSION_ID);

function excerpt(text = "") {
  return text
    .replace(/("(?:access|refresh)_?token"\s*:\s*)"(?:[^"\\]|\\.)*(?:"|$)/giu, '$1"[redacted]"')
    .replace(/sk-ant-[a-z0-9_-]+|Bearer\s+\S+|eyJ[a-z0-9_-]+\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)?/giu, "[redacted]")
    .trim()
    .slice(0, 512);
}

function acquire(file: string, now: number) {
  const id = randomUUID();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, ts: now, id }), { flag: "wx" });
      return () => {
        try {
          if (readFileSync(file, "utf8").includes(id)) unlinkSync(file);
        } catch {}
      };
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") return;
    }
    try {
      if (now - statSync(file).mtimeMs <= lockTTL) return;
      unlinkSync(file);
    } catch {}
  }
}

export class Credentials {
  private readonly logs = new Set<Log>();
  private timer?: ReturnType<typeof setTimeout>;
  private scheduled = 0;
  private seen?: string;
  private missing = false;
  private dead?: string;
  private rejected?: string;
  private skipped?: string;
  private inflight?: Promise<Token | Failure>;
  private readonly file: string;
  private readonly lock: string;
  private readonly recovery: string;
  private readonly exec: Exec;
  private readonly now: () => number;

  constructor(
    private readonly account: Account,
    options: Options = {},
  ) {
    const dir = options.lockDir ?? lockDir;
    this.exec = options.exec ?? execFileAsync;
    this.now = options.now ?? Date.now;
    this.file = path.join(account.configDir, ".credentials.json");
    const digest = createHash("sha256").update(`file:${account.configDir}`).digest("hex").slice(0, 16);
    this.lock = path.join(dir, `claude-auth-refresh-${digest}.lock`);
    this.recovery = path.join(dir, `claude-auth-recovery-${digest}`);
  }

  private log(effect: Effect.Effect<void>) {
    this.logs.values().next().value?.(effect);
  }

  listen(log: Log) {
    const listener: Log = (effect) => log(effect);
    this.logs.add(listener);
    const { id } = this.account;
    if (this.logs.size === 1) {
      const checks = active.get(id) ?? new Set();
      active.set(id, checks.add(this.ready));
      this.poll();
    }
    return () => {
      if (!this.logs.delete(listener) || this.logs.size) return;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.scheduled = 0;
      const checks = active.get(id);
      checks?.delete(this.ready);
      if (!checks?.size) active.delete(id);
    };
  }

  private readonly poll = () => {
    this.scheduled = 0;
    void this.renewEarly().catch(() =>
      this.log(Effect.logWarning("anthropic: early renewal failed", { file: this.file })),
    );
  };

  private schedule(stored?: Token) {
    if (!this.logs.size) return;
    const window = this.skipped ? margin : early;
    const now = this.now();
    const at = stored && !this.dead && this.fresh(stored) ? stored.expiresAt - window : 0;
    const due = at > now ? at : Math.min(this.scheduled || Infinity, now + 60_000);
    if (this.scheduled === due) return;
    this.scheduled = due;
    clearTimeout(this.timer);
    this.timer = setTimeout(this.poll, Math.min(due - now, 2_147_483_647));
  }

  readonly ready = () => {
    const stored = this.read();
    return !!stored && this.fresh(stored) && (this.dead !== stored.refreshToken || this.seen !== stored.accessToken);
  };

  private fresh(token: Token) {
    return token.accessToken !== this.rejected && token.expiresAt > this.now() + margin;
  }

  reject(token: string) {
    if (token !== this.seen) return;
    this.rejected = token;
    this.schedule();
  }

  get() {
    return this.renew();
  }

  async renew(rejected?: string): Promise<Token | Failure> {
    if (shelled()) return "shell";
    const stored = this.adopt();
    if (!stored || stored.refreshToken === this.dead) return "login";
    if (rejected) this.reject(rejected);
    if (this.fresh(stored)) return stored;
    const next = await this.renewing(stored);
    return typeof next !== "string" && !this.fresh(next) ? "transient" : next;
  }

  async renewEarly() {
    if (shelled()) return;
    const stored = this.adopt();
    if (!stored || stored.refreshToken === this.dead) return;
    if (this.fresh(stored) && (stored.expiresAt > this.now() + early || this.skipped === stored.accessToken)) return;
    await this.renewing(stored);
  }

  private renewing(stored: Token) {
    this.inflight ??= this.refresh(stored.accessToken).finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private read(): Token | undefined {
    if (shelled()) return;
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      const { accessToken, refreshToken, expiresAt } = data.claudeAiOauth ?? data;
      if (typeof accessToken !== "string" || typeof refreshToken !== "string" || typeof expiresAt !== "number") return;
      if (accessToken && refreshToken && Number.isFinite(expiresAt)) return { accessToken, refreshToken, expiresAt };
    } catch {
      return;
    }
  }

  private adopt() {
    const stored = this.read();
    if (!stored) {
      this.missing = true;
      this.schedule();
      return;
    }
    const changed = this.seen !== undefined && this.seen !== stored.accessToken;
    this.seen = stored.accessToken;
    if (changed || this.dead !== stored.refreshToken) this.dead = undefined;
    if (changed) {
      this.rejected = undefined;
      this.skipped = undefined;
    }
    this.schedule(stored);
    if (this.fresh(stored) && !this.dead && (changed || this.missing)) {
      this.missing = false;
      const { id, configDir } = this.account;
      for (const notify of listeners) notify({ id, configDir, at: this.now() });
    }
    return stored;
  }

  private async refresh(stale: string): Promise<Token | Failure> {
    const release = acquire(this.lock, this.now());
    if (!release) {
      for (let waited = 0; waited < 5_000; waited += 250) {
        await Bun.sleep(250);
        const stored = this.adopt();
        if (stored && stored.accessToken !== stale && this.fresh(stored)) return stored;
      }
      return "transient";
    }
    try {
      const current = this.adopt();
      if (!current || current.refreshToken === this.dead) return "login";
      if (current.accessToken !== stale && this.fresh(current)) return current;
      const retry = this.reserve();
      if (retry === undefined) return "transient";
      return await this.recover(current, retry);
    } finally {
      release();
    }
  }

  private reserve() {
    try {
      let retry = false;
      try {
        const marker = readFileSync(this.recovery, "utf8");
        const prior = marker ? JSON.parse(marker) : { at: statSync(this.recovery).mtimeMs };
        if (Number.isFinite(prior?.at)) {
          retry = prior.early === true;
          if (this.now() < prior.at + (retry ? quick : recoveryCooldown)) return;
        }
      } catch (error) {
        if (!(error instanceof SyntaxError) && !(error instanceof Error && "code" in error && error.code === "ENOENT"))
          throw error;
      }
      writeFileSync(this.recovery, JSON.stringify({ at: this.now() }), { mode: 0o600 });
      return retry;
    } catch {
      this.log(Effect.logWarning("anthropic: CLI recovery cooldown unavailable", { file: this.recovery }));
      return;
    }
  }

  private updateMarker(action: "clear" | "retry") {
    try {
      if (action === "retry")
        writeFileSync(this.recovery, JSON.stringify({ at: this.now(), early: true }), { mode: 0o600 });
      else unlinkSync(this.recovery);
    } catch {
      this.log(Effect.logWarning("anthropic: CLI recovery cooldown not cleared", { file: this.recovery }));
    }
  }

  private async run() {
    const cwd = path.join(os.tmpdir(), "opencode");
    mkdirSync(cwd, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAUDE_CONFIG_DIR: this.account.configDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[key];
    this.log(Effect.logInfo("anthropic: CLI recovery started", { file: this.file }));
    return this.exec(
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
      { cwd, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 16_384 },
    );
  }

  private async recover(current: Token, retry: boolean): Promise<Token | Failure> {
    let output: Output;
    try {
      output = { ...(await this.run()), code: 0 };
    } catch (error) {
      output = error as Output;
    }
    const stored = this.adopt();
    if (stored && stored.accessToken !== current.accessToken && this.fresh(stored)) {
      this.log(Effect.logInfo("anthropic: credentials recovered by CLI", { file: this.file }));
      this.updateMarker("clear");
      return stored;
    }
    const { code, signal, killed, stdout, stderr } = output;
    const combined = `${stdout}\n${stderr}`;
    const login = !stored || terminal.test(combined) || isOAuthNotAllowed(combined);
    if (!login && code === 0 && this.fresh(current)) {
      this.skipped = current.accessToken;
      this.schedule(current);
      this.updateMarker("clear");
      return current;
    }
    this.log(
      Effect.logWarning("anthropic: CLI recovery failed", {
        file: this.file,
        code: code ?? null,
        signal: signal ?? null,
        killed: killed ?? false,
        stderr: excerpt(stderr),
        stdout: excerpt(stdout),
      }),
    );
    if (login) {
      this.dead = current.refreshToken;
      this.schedule();
      return "login";
    }
    if (!retry && this.fresh(current)) this.updateMarker("retry");
    return "transient";
  }
}
