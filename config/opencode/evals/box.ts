import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type Copy, live, scratch } from "./copy.ts";
import { type Call, patient, type Real, type Verdict } from "./wire.ts";

const home = homedir();
const dotfiles = path.join(home, "dotfiles");
const modules = path.join(live, "config/opencode/node_modules");

const dropped = ["revive", "hyprd", "browser"];

const links = {
  ".config/opencode": "config/opencode",
  ".config/git": "config/git",
  ".config/zsh": "config/zsh",
  ".zshenv": "config/zsh/zshenv",
};
const etc = ["passwd", "group", "hosts", "localtime", "nsswitch.conf", "ssl", "ca-certificates", "ld.so.cache", "zsh"];
const helpers = ["/usr/bin/agy", "/usr/bin/uv"].filter((file) => existsSync(file));
const mounts = ["dotfiles", "cogikyo/skills"];

const catalog = path.join(scratch, "catalog.json");

async function models() {
  const file = Bun.file(catalog);
  if ((await file.exists()) && Date.now() - file.lastModified < 24 * 60 * 60_000) return;
  const query = "type=chat,image,video,decision&include=openai-codex,openai-chatgpt";
  const response = await fetch(`https://models.opencode.ai/experimental/v2.0/api.json?${query}`);
  if (!response.ok) throw new Error(`box: model catalog returned ${response.status}`);
  const all: Record<string, unknown> = await response.json();
  const { experimental } = await Bun.file(path.join(live, "config/opencode/opencode.json")).json();
  const allowed = new Set(experimental.policies.map(({ resource }: { resource: string }) => resource));
  await Bun.write(file, JSON.stringify(Object.fromEntries(Object.entries(all).filter(([id]) => allowed.has(id)))));
}

export class Lost extends Error {}

export type Player = {
  model(kind: string, request: Request): Promise<Response>;
  tool(call: Call, real?: Real): Promise<Verdict>;
  context(seen: unknown): void;
  step(): boolean;
};

async function furnish(run: string) {
  const own = path.join(run, "home");
  const write = (file: string, text: string) => Bun.write(path.join(own, file), text);
  for (const dir of [...mounts, ".config"]) await mkdir(path.join(own, dir), { recursive: true });
  for (const [link, target] of Object.entries(links)) await symlink(path.join(dotfiles, target), path.join(own, link));
  const token = { accessToken: "eval-dummy", refreshToken: "eval-dummy", expiresAt: Date.UTC(2099, 0) };
  await write(".claude-cogikyo/.credentials.json", JSON.stringify({ claudeAiOauth: token }));
  await write(".local/state/neumann/api-key", "none");
  await write("cogikyo/AGENTS.md", "");
  for (const part of ["box", "standin.ts", "wire.ts"])
    await cp(path.join(import.meta.dir, part), path.join(run, "code", part), { recursive: true });
  for (const dir of ["sock", "tmp", "worktrees"]) await mkdir(path.join(run, dir));
  return own;
}

async function repo(dir: string) {
  await mkdir(dir, { recursive: true });
  await $`git init -q -b master`.cwd(dir).quiet();
}

function sandbox(copy: Copy, run: string, env: Record<string, string>) {
  const ro = (from: string, to = from) => ["--ro-bind", from, to];
  return [
    ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"],
    Object.entries(env).flatMap(([name, value]) => ["--setenv", name, value]),
    ro("/usr"),
    ["bin", "sbin"].flatMap((dir) => ["--symlink", "usr/bin", `/${dir}`]),
    ["lib", "lib64"].flatMap((dir) => ["--symlink", "usr/lib", `/${dir}`]),
    etc.flatMap((file) => ["--ro-bind-try", `/etc/${file}`, `/etc/${file}`]),
    ro("/opt/claude-code"),
    ["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", path.join(run, "tmp"), "/tmp/opencode"],
    ["--bind", path.join(run, "home"), home],
    ro(copy.dir, dotfiles),
    ["--bind", path.join(run, "worktrees"), path.join(dotfiles, ".worktrees")],
    ro(modules, path.join(dotfiles, "config/opencode/node_modules")),
    ...["skills", "AGENTS.md"].map((part) => ro(path.join(copy.cogikyo, part), path.join(home, "cogikyo", part))),
    ro(path.join(run, "code"), "/run/eval/code"),
    ro(modules, "/run/eval/node_modules"),
    // Usage probes can't reach their services here.
    helpers.flatMap((file) => ro("/usr/bin/false", file)),
    ro(catalog, "/run/eval/models.json"),
    ["--bind", path.join(run, "sock"), "/run/eval/sock"],
    ["--chdir", dotfiles, "--", "bun", "--no-install", "/run/eval/code/box/init.ts"],
  ].flat();
}

function serve(run: string, players: Map<string, Player>) {
  const on = (id: string | null) => {
    const player = players.get(id ?? "");
    if (!player) throw new Error(`no case is playing in ${id}`);
    return player;
  };
  const listen = (name: string, answer: (request: Request) => Promise<Response>) =>
    Bun.serve({
      unix: path.join(run, "sock", `${name}.sock`),
      ...patient,
      fetch: answer,
      error: (error) => new Response(error.message, { status: 500 }),
    });
  const model = listen("model", async (request) =>
    on(request.headers.get("x-eval-session")).model(request.headers.get("x-eval-kind") ?? "", request),
  );
  const world = listen("world", async (request) => {
    const body = await request.json();
    const route = new URL(request.url).pathname;
    if (route === "/tool") return Response.json(await on(body.call.sessionID).tool(body.call, body.real));
    // Plugins also build prompts outside plays.
    if (route === "/context") return Response.json(players.get(body.sessionID)?.context(body.seen) ?? {});
    return Response.json({ stop: players.get(body.sessionID)?.step() ?? false });
  });
  return () => Promise.all([model.stop(true), world.stop(true)]);
}

async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined>) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

export type Box = Awaited<ReturnType<typeof open>>;

export async function open(copy: Copy) {
  const runs = path.join(scratch, "runs");
  await mkdir(runs, { recursive: true });
  const run = await mkdtemp(path.join(runs, `${copy.id}-`));
  const [own] = await Promise.all([furnish(run), models()]);
  const players = new Map<string, Player>();
  const unserve = serve(run, players);
  const password = randomUUID();
  const plugins = [...dropped.map((id) => `-${id}`), "/run/eval/code/box/plugin"];
  const args = sandbox(copy, run, {
    HOME: home,
    USER: "cullyn",
    LOGNAME: "cullyn",
    SHELL: "/usr/bin/zsh",
    LANG: "en_US.UTF-8",
    TERM: "dumb",
    PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin`,
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_MODELS_PATH: "/run/eval/models.json",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins }),
  });
  const log = Bun.file(path.join(run, "server.log"));
  const child = Bun.spawn(["bwrap", ...args], { stdin: "ignore", stdout: log, stderr: log, env: { PATH: "/usr/bin" } });
  const lost = new AbortController();
  let closing = false;
  void child.exited.then(async (code) => {
    if (closing) return;
    lost.abort(new Lost(`the box died (exit ${code}); see ${log.name}`));
    await unserve();
  });

  const api = async (method: string, route: string, body?: unknown, dir = dotfiles) => {
    const url = new URL(`http://box/api/${route}`);
    url.searchParams.set("location[directory]", dir);
    const response = await fetch(url, {
      unix: path.join(run, "sock/server.sock"),
      method,
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeout: false,
      signal: lost.signal,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`);
    const json = text ? JSON.parse(text) : undefined;
    return json?.data ?? json;
  };

  const ready = async (dir: string) =>
    until(`plugins in ${dir}`, 30_000, async () => {
      if (lost.signal.aborted) throw lost.signal.reason;
      const loaded: { id: string; state: { status: string; error?: string } }[] = await api(
        "GET",
        "plugin",
        undefined,
        dir,
      ).catch(() => []);
      const failed = loaded.find(({ state }) => state.status === "failed");
      if (failed) throw new Error(`box: plugin ${failed.id} failed: ${failed.state.error}`);
      return loaded.some(({ id, state }) => id === "zz-eval" && state.status === "active") ? true : undefined;
    });

  const under = [
    ["/tmp/opencode", path.join(run, "tmp")],
    [path.join(dotfiles, ".worktrees"), path.join(run, "worktrees")],
    [dotfiles, undefined],
    [home, own],
  ] as const;

  const placed = new Map<string, Promise<void>>();

  const place = async (given: string) => {
    const dir = path.resolve(given.replace(/^(~|\$HOME)(?=\/|$)/, home));
    const [root, real] = under.find(([base]) => dir === base || dir.startsWith(`${base}/`)) ?? [];
    if (!root || !real || dir === root) return;
    const made = path.join(real, path.relative(root, dir));
    const making = placed.get(made) ?? repo(made);
    placed.set(made, making);
    await making;
  };

  const enter = async (dir: string) => {
    if (path.relative(home, dir).startsWith("..")) throw new Error(`box: ${dir} is outside ${home}`);
    await place(dir);
    await ready(dir);
  };

  const stop = async () => {
    closing = true;
    child.kill();
    await child.exited;
    await unserve();
  };
  const close = async () => {
    await stop();
    await rm(run, { recursive: true, force: true });
  };
  try {
    await ready(dotfiles);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    copy,
    run,
    lost: lost.signal,
    players,
    api,
    place,
    enter,
    close,
  };
}
