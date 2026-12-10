import { readdirSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { profile } from "../gemini/agy.ts";

export const home = homedir();
export const scratch = path.join(home, ".local/state/opencode/scratch");
export const brain = path.join(profile, "antigravity-cli", "brain");
export const kept = [brain];
export const temp = "/tmp/opencode";
export const firefox = [".mozilla/firefox", ".config/mozilla/firefox"].map((root) => path.join(home, root));

const stores = [".local/share", ".local/state"].map((store) => path.join(home, store));
const opencodeDatabase = /^opencode\.db(?:-wal|-shm)?$/u;
const opencodeDatabaseFiles = ["opencode.db", "opencode.db-wal", "opencode.db-shm"];
const opencodeSecret = /^(?:auth\.json|account\.json|service(?:-[\w.-]+)?\.json)$/u;
const claudeStores = [
  ".credentials.json",
  ".claude.json",
  "projects",
  "sessions",
  "history.jsonl",
  "file-history",
  "shell-snapshots",
  "session-env",
  "backups",
  "debug",
  "daemon/control.key",
];
const fixed = [
  ".ssh",
  ".gnupg",
  ".password-store",
  ".auth",
  ".local/share/keyrings",
  ".local/.owm_api_key",
  ".local/share/dotfiles",
  ".local/share/mkcert/rootCA-key.pem",
  ".local/share/dev-certs/localhost-key.pem",
  ".local/share/vitest/.vitest-secret-token",
  ".local/share/atuin",
  ".local/share/Trash",
  ".local/share/hyprd/firefox-profiles",
  ".local/state/hyprd/firefox-profiles",
  ".local/state/hyprd/browser-sessions",
  ".local/state/firefox-sessions",
  ".local/state/dotfiles/secrets-manifest.approved",
  ".docker/config.json",
  ".histfile",
  ".pki",
  ".config/gh/hosts.yml",
  ".config/chromium",
  ".config/BraveSoftware",
  ".config/Slack",
  ".config/Grok Bot",
  ".config/grok-bot-x",
  ".zoom",
  ".tableplus/settings/connections.json",
  ".claude.json",
  ".config/claude",
  ".local/state/grok-bot",
  ".local/state/grok-bot-x",
  ".cache/spotify",
  ".codex",
  ".grok",
  ".grokbot",
  "LeadPier/.pier/secrets.yaml",
  "LeadPier/frontend/.env.local",
  "downloads/test-project-1782174228707-78cbdca843f8.json",
  "downloads/Addrawtech CAPI Firing - Sheet1.csv",
].map((secret) => path.join(home, secret));
const system = ["/proc", "/sys", "/dev"];
export const churned = new Set(["tmp", "cache"]);
const maxLinks = 40;

function absent(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function secrets() {
  const unlisted: string[] = [];
  const entries = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (!absent(error)) unlisted.push(dir);
      return [];
    }
  };
  const dirs = [path.join(home, ".config/opencode")];
  for (const store of stores) {
    for (const { name } of entries(store).filter((entry) => entry.name.startsWith("opencode"))) {
      dirs.push(path.join(store, name), path.join(store, name, "opencode"));
    }
  }
  const files = dirs.flatMap((dir) => {
    const found = entries(dir);
    const names = found.filter((entry) => opencodeSecret.test(entry.name)).map((entry) => entry.name);
    if (found.some((entry) => opencodeDatabase.test(entry.name))) names.push(...opencodeDatabaseFiles);
    return names.map((name) => path.join(dir, name));
  });
  const claude = entries(home)
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name.startsWith(".claude"))
    .flatMap((entry) => claudeStores.map((store) => path.join(home, entry.name, store)));
  return [...new Set([...fixed, profile, ...firefox, ...claude, ...files, ...unlisted])].toSorted();
}

function canonical(target: string) {
  try {
    return realpathSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function located(target: string): string {
  const real = canonical(target);
  if (real !== undefined) return real;
  const parent = path.dirname(target);
  return parent === target ? target : path.join(located(parent), path.basename(target));
}

export function within(child: string, parent: string) {
  return child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
}

function churn(target: string, roots: string[]) {
  return roots.some((root) => {
    if (!within(target, root) || target === root) return false;
    const [, dir] = path.relative(root, target).split(path.sep);
    return churned.has(dir);
  });
}

type Secret = { path: string; kept: string[] };

type Fence = { hidden: Secret[]; roots: string[] };

function forms(secret: string) {
  try {
    return [realpathSync(secret)];
  } catch (error) {
    if (absent(error)) return [];
  }
  try {
    return [path.join(located(path.dirname(secret)), path.basename(secret))];
  } catch {
    return [];
  }
}

function fence(): Fence {
  const hidden = secrets().flatMap((secret) => {
    const inner = kept.filter((keep) => keep !== secret && within(keep, secret));
    return [secret, ...forms(secret)].map((form) => ({
      path: form,
      kept: inner.map((keep) => path.join(form, path.relative(secret, keep))),
    }));
  });
  const real = canonical(scratch);
  return { hidden, roots: real && real !== scratch ? [scratch, real] : [scratch] };
}

function hides(rules: Fence, target: string) {
  return rules.hidden.some(
    (secret) =>
      within(target, secret.path) && !secret.kept.some((keep) => within(target, keep) || within(keep, target)),
  );
}

export function screen() {
  const rules = fence();
  return (target: string) => {
    let real: string;
    try {
      real = located(target);
    } catch {
      return true;
    }
    return [target, real].some((form) => hides(rules, form));
  };
}

function refusal(target: string, rules: Fence) {
  if (system.some((dir) => within(target, dir))) return `${target} is under /proc, /sys, or /dev`;
  if (churn(target, rules.roots)) {
    return `${target} is under a session scratch tmp/ or cache/ directory, whose entries can be swapped while a host tool reads them; read it through the shell with cat or sed -n, or copy it to a new name at the scratch root and read that (overwriting an existing root file fails)`;
  }
  if (hides(rules, target)) return `${target} is hidden from read-only agents`;
  return undefined;
}

function sweep(target: string, rules: Fence) {
  if (target === home) return `${target} is the home directory`;
  if (rules.roots.some((root) => within(root, target) || path.dirname(target) === root)) {
    return `${target} contains session scratch tmp/ or cache/ directories`;
  }
  return undefined;
}

export function expand(target: string) {
  if (target === "~") return home;
  return target.startsWith("~/") ? path.join(home, target.slice(2)) : target;
}

export function tilde(target: string) {
  return within(target, home) ? `~${target.slice(home.length)}` : target;
}

export async function confine(target: string, base: string, recursive: boolean) {
  const lexical = path.resolve(base, expand(target));
  const rules = fence();
  const check = (candidate: string) => {
    const reason = refusal(candidate, rules) ?? (recursive ? sweep(candidate, rules) : undefined);
    if (reason) throw new Error(reason);
  };
  check(lexical);
  const resolved = await trace(lexical, rules);
  check(resolved);
  if ((await realpath(lexical)) !== resolved) throw new Error(`${lexical} changed while it was being resolved`);
  return resolved;
}

async function trace(lexical: string, rules: Fence) {
  const pending = lexical.split(path.sep).filter(Boolean);
  let current = "/";
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift() as string;
    if (part === ".") continue;
    const next = part === ".." ? path.dirname(current) : path.join(current, part);
    const reason = refusal(next, rules);
    if (reason) throw new Error(reason);
    if (part === ".." || !(await lstat(next)).isSymbolicLink()) {
      current = next;
      continue;
    }
    if (++links > maxLinks) throw new Error(`${lexical} has too many levels of symbolic links`);
    const link = await readlink(next);
    if (path.isAbsolute(link)) current = "/";
    pending.unshift(...link.split(path.sep).filter(Boolean));
  }
  return current;
}
