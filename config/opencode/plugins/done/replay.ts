import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtempDisposable, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Git } from "./worktree.ts";

export const lab = "/home/cullyn/apps/lab.cogikyo.com";
export const dotfiles = "/home/cullyn/dotfiles";
export const proofFile = "config/opencode/plugins/sessions/proof.ts";
export type Rebase = {
  base: string;
  onto: string;
  commits: string[];
  stops: { from: string; to: string }[];
};
const modules = "/home/cullyn/.go/pkg/mod";
const templ = "github.com/a-h/templ@v0.3.1100";
const css = "views/static/css/main.min.css";
const input = /^views\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:go|css|templ)$/u;
const generated = (file: string) => file === css || (input.test(file) && file.endsWith("_templ.go"));
const oid = /^[0-9a-f]{40}$/u;
const run = promisify(execFile);
type Repo = { dir: string; signal: AbortSignal; git: Git; env: NodeJS.ProcessEnv };
type Commit = { hash: string; tree: string; parent: string; identity: string };
type Tree = Map<string, string>;

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error("Incomplete Git replay");
}

async function clean({ dir, git }: Repo, main: string, target: string) {
  await Array.fromAsync([".git/index", ".git/objects", ".worktrees"], async (file) => {
    const name = `${main}/${file}`;
    requireProof((await realpath(name)) === name);
  });
  requireProof((await git(main, "rev-parse", "--verify", "HEAD")) === target);
  await copyFile(`${main}/.git/index`, `${dir}/index`);
  const check = (...args: string[]) => git(dir, `--work-tree=${main}`, ...args);
  requireProof(!(await check("ls-files", "-v", "-z")).split("\0").some((line) => line && !line.startsWith("H ")));
  const cache = main === dotfiles ? ["--exclude=**/__pycache__/*.pyc"] : [];
  requireProof(!(await check("ls-files", "--others", "--exclude-standard", "--exclude=/.worktrees/", ...cache, "-z")));
  await Array.fromAsync([[], ["--cached"]], (args) =>
    check("diff-index", "--quiet", "--no-ext-diff", "--no-textconv", ...args, target, "--"),
  );
}

async function batch({ dir, env, signal }: Repo, type: "commit" | "blob", hashes: string[]) {
  requireProof(hashes.length && hashes.every((hash) => oid.test(hash)));
  const job = run("/usr/bin/git", ["cat-file", "--batch"], {
    cwd: dir,
    env,
    signal,
    encoding: "buffer",
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  });
  job.child.stdin!.end(`${hashes.join("\n")}\n`);
  const { stdout, stderr } = await job;
  requireProof(!stderr.length);
  let offset = 0;
  const objects = hashes.map((hash) => {
    const end = stdout.indexOf(10, offset);
    requireProof(end > offset);
    const [id, kind, size] = stdout.toString("ascii", offset, end).split(" ");
    requireProof(id === hash && kind === type && /^\d+$/u.test(size));
    offset = end + 1 + Number(size);
    requireProof(stdout[offset++] === 10);
    const data = stdout.subarray(end + 1, offset - 1);
    requireProof(createHash("sha1").update(`${type} ${size}\0`).update(data).digest("hex") === hash);
    return data;
  });
  requireProof(offset === stdout.length);
  return objects;
}

async function history(repo: Repo, limit: number, ...refs: string[]): Promise<Commit[]> {
  const hashes = (await repo.git(repo.dir, "rev-list", `--max-count=${limit + 1}`, ...refs, "--")).split("\n");
  requireProof(hashes.length <= limit);
  const commits = await batch(repo, "commit", hashes);
  return commits.map((data, i) => {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(data);
    const end = raw.indexOf("\n\n");
    const header =
      /^tree ([a-f0-9]{40})\n(?:parent ([a-f0-9]{40})\n)?(author .+ <[^>]*> \d+ [+-]\d{4})\ncommitter /u.exec(raw);
    requireProof(end > 0 && header && !raw.includes("\0"));
    const [, tree, parent = "", author] = header;
    if (i + 1 < hashes.length) requireProof(parent === hashes[i + 1]);
    return { hash: hashes[i], tree, parent, identity: author + raw.slice(end) };
  });
}

async function pairs(repo: Repo, tip: string, target: string, onto?: string) {
  const missing = await history(repo, 16, tip, `^${target}`);
  const base = missing.at(-1)!.parent;
  requireProof(oid.test(base));
  const landed = await history(repo, 1024, target, `^${base}`);
  requireProof(landed.at(-1)?.parent === base);
  let position = -1;
  const chain = missing
    .map((old) => {
      const candidates = landed.filter((item) => item.identity === old.identity);
      requireProof(candidates.length === 1);
      const index = landed.indexOf(candidates[0]);
      requireProof(index > position);
      position = index;
      return { old, current: candidates[0] };
    })
    .toReversed();
  if (onto) requireProof(chain.every(({ current }, i) => current.parent === (i ? chain[i - 1].current.hash : onto)));
  return chain;
}

async function entriesOf({ git, dir }: Repo, hash: string, main: string) {
  const result: Tree = new Map();
  const entries = (await git(dir, "ls-tree", "-rlz", hash)).split("\0");
  requireProof(entries.pop() === "" && entries.length <= 4096);
  for (const entry of entries) {
    const match = /^(100644|100755|120000) blob ([0-9a-f]{40}) +\d+\t([\w@.,/-]+)$/u.exec(entry);
    requireProof(match);
    const [, mode, id, file] = match;
    if (main !== dotfiles) requireProof(mode !== "120000" && !file.includes(","));
    requireProof(
      !result.has(file) && !file.split("/").some((part) => ["", ".", "..", ".gitattributes"].includes(part)),
    );
    if (/^views\/.*\.(?:go|css|templ)$/u.test(file)) requireProof(input.test(file));
    result.set(file, `${mode} ${id}`);
  }
  return result;
}

async function merge({ git, dir }: Repo, old: Commit, current: Commit) {
  const args = [
    "merge-tree",
    "--write-tree",
    "-z",
    "--name-only",
    "--no-messages",
    `--merge-base=${old.parent}`,
    current.parent,
    old.hash,
  ];
  try {
    const result = await git(dir, ...args);
    requireProof(result === `${current.tree}\0`);
    return { hash: result.slice(0, -1), conflicts: [] };
  } catch (error) {
    requireProof(error instanceof Error && "code" in error && error.code === 1 && "stderr" in error && !error.stderr);
    requireProof("stdout" in error && typeof error.stdout === "string" && error.stdout.endsWith("\0"));
    const [hash, ...conflicts] = error.stdout.slice(0, -1).split("\0");
    requireProof(oid.test(hash) && conflicts.length && conflicts.length <= 8);
    return { hash, conflicts };
  }
}

async function compare(repo: Repo, old: Commit, current: Commit, main: string) {
  const { hash, conflicts } = await merge(repo, old, current);
  if (main === dotfiles) {
    if (!conflicts.length) return;
    requireProof(conflicts.length === 1 && conflicts[0] === proofFile);
  } else requireProof(conflicts.every(generated));
  const [base, original, onto, landed, replay] = await Array.fromAsync(
    [old.parent, old.hash, current.parent, current.hash, hash],
    (rev) => entriesOf(repo, rev, main),
  );
  if (!conflicts.length) return;
  requireProof(replay.size === landed.size);
  for (const [file, entry] of replay) requireProof(entry === landed.get(file) || conflicts.includes(file));
  const changed = (file: string) =>
    original.has(file) &&
    landed.has(file) &&
    original.get(file)?.slice(7) !== base.get(file)?.slice(7) &&
    landed.get(file)?.slice(7) !== onto.get(file)?.slice(7);
  for (const file of conflicts) {
    requireProof([base, original, onto, landed, replay].every((side) => side.get(file)?.startsWith("100644 ")));
    requireProof(changed(file) && base.get(file) !== onto.get(file));
    if (main === lab && file !== css) requireProof(changed(file.replace(/_templ\.go$/u, ".templ")));
  }
  if (main === dotfiles) await substitutions(repo, [base, original, onto, landed]);
  else requireProof([...original.keys()].some((file) => input.test(file) && !generated(file) && changed(file)));
  return { original, landed, conflicts };
}

async function substitutions(repo: Repo, sides: Tree[]) {
  const blobs = await batch(
    repo,
    "blob",
    sides.map((side) => side.get(proofFile)!.slice(7)),
  );
  const [base, original, onto] = blobs.slice(0, 3).map((blob) => {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(blob);
    requireProof(!text.includes("\0") && text.endsWith("\n"));
    return text.split("\n");
  });
  requireProof(base.length === onto.length);
  const edits = new Map<string, string>();
  for (const [i, from] of base.entries()) {
    const to = onto[i];
    if (from === to) continue;
    requireProof(from.trim() && to.trim() && edits.size < 16);
    for (const lines of [base, original]) {
      requireProof(lines.includes(from) && lines.indexOf(from) === lines.lastIndexOf(from) && !lines.includes(to));
    }
    requireProof(!onto.includes(from) && onto.indexOf(to) === onto.lastIndexOf(to));
    edits.set(from, to);
  }
  const rebuilt = original.map((line) => edits.get(line) ?? line).join("\n");
  requireProof(edits.size && blobs[3].equals(Buffer.from(rebuilt)));
}

export async function resolved(
  repo: Repo,
  { target, tips }: { target: string; tips: string[] },
  { base, onto, commits, stops }: Rebase,
  removed: () => Promise<boolean>,
) {
  if (!(await removed())) return false;
  await clean(repo, dotfiles, target);
  const witnessed = await Array.fromAsync(stops, async ({ from, to }) => ({
    from: await repo.git(repo.dir, "rev-parse", "--verify", `${from}^{commit}`),
    to: await repo.git(repo.dir, "rev-parse", "--verify", `${to}^{commit}`),
  }));
  const stopped = await pairs(repo, witnessed.at(-1)!.from, target, onto);
  requireProof(stopped[0].old.parent === base && stopped.length <= commits.length);
  const resolutions = new Map<string, Commit>();
  await Array.fromAsync(stopped, async ({ old, current }) => {
    if (!(await compare(repo, old, current, dotfiles))) return;
    const stop = witnessed[resolutions.size];
    requireProof(stop?.from === old.hash && stop.to === current.hash);
    resolutions.set(current.hash, old);
  });
  requireProof(resolutions.size === stops.length);
  const recorded = new Set(commits);
  requireProof(recorded.size === commits.length);
  await Array.fromAsync(tips, async (tip) => {
    if (resolutions.has(tip)) return;
    const chain = await pairs(repo, tip, target, onto);
    requireProof(chain.length <= commits.length && tip.startsWith(commits[chain.length - 1]));
    await Array.fromAsync(chain, async ({ old, current }, i) => {
      if (old.hash.startsWith(commits[i])) recorded.delete(commits[i]);
      const conflict = await compare(repo, old, current, dotfiles);
      const prior = resolutions.get(current.hash);
      requireProof(Boolean(conflict) === Boolean(prior));
      if (prior && old.hash !== prior.hash) requireProof(!(await merge(repo, old, prior)).conflicts.length);
    });
  });
  requireProof(!recorded.size);
  await clean(repo, dotfiles, target);
  return removed();
}

const sandbox = [
  "--unshare-all",
  "--die-with-parent",
  "--new-session",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--tmpfs",
  "/tmp",
];
const libraries = ["libc.so.6", "libm.so.6", "libdl.so.2", "libpthread.so.0", "libgcc_s.so.1", "librt.so.1"].flatMap(
  (name) => ["--ro-bind", `/usr/lib/${name}`, `/usr/lib/${name}`],
);

async function compiler(signal: AbortSignal) {
  await using out = await mkdtempDisposable(path.join(tmpdir(), "done-templ-"));
  requireProof((await realpath(`${modules}/${templ}`)) === `${modules}/${templ}`);
  await run(
    "/usr/bin/bwrap",
    [
      ...sandbox,
      "--ro-bind",
      "/usr/lib/go",
      "/go",
      "--ro-bind",
      modules,
      "/modules",
      "--bind",
      out.path,
      "/out",
      "--chdir",
      `/modules/${templ}`,
      "--",
      "/go/bin/go",
      "build",
      "-mod=readonly",
      "-o",
      "/out/templ",
      "./cmd/templ",
    ],
    {
      signal,
      timeout: 20000,
      env: {
        PATH: "/go/bin",
        HOME: "/tmp",
        CGO_ENABLED: "0",
        GOMODCACHE: "/modules",
        GOCACHE: "/tmp/cache",
        GOTOOLCHAIN: "local",
        GOENV: "off",
        GOTELEMETRY: "off",
        GOWORK: "off",
        GOPROXY: "off",
      },
    },
  );
  return await readFile(`${out.path}/templ`);
}

function stylesheet(file: string, data: Buffer, files: Map<string, Buffer>) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  for (const part of text.split("@").slice(1)) {
    if (/^(?:container|font-face|keyframes|layer|media|property|starting-style|supports|theme)[\s{]/u.test(part))
      continue;
    if (
      file === "views/static/css/main.css" &&
      /^(?:import "tailwindcss" source\(none\)|source "\.\.\/\.\.\/\*\*\/\*\.(?:go|templ)");/u.test(part)
    )
      continue;
    const local = /^import "(\.\.?\/[\w/-]+\.css)";/u.exec(part)?.[1];
    requireProof(local && files.has(path.join(path.dirname(file), local)));
  }
}

async function regenerate(repo: Repo, files: Map<string, Buffer>, conflicts: string[], binary?: Buffer) {
  await using snapshot = await mkdtempDisposable(`${repo.dir}/snapshot-`);
  const dir = snapshot.path;
  const work = `${dir}/work`;
  const options = {
    env: {},
    signal: repo.signal,
    encoding: "buffer",
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  } as const;
  const mounts = [...sandbox, "--ro-bind", work, "/work", "--chdir", "/work"];
  await Array.fromAsync(files, async ([file, data]) => {
    if (conflicts.includes(file)) return;
    if (file.endsWith(".css")) stylesheet(file, data, files);
    await mkdir(path.dirname(`${work}/${file}`), { recursive: true });
    await writeFile(`${work}/${file}`, data, { flag: "wx" });
  });
  if (binary) {
    await writeFile(`${dir}/templ`, binary, { mode: 0o500, flag: "wx" });
    await Array.fromAsync(
      conflicts.filter((name) => name !== css),
      async (file) => {
        const source = file.replace(/_templ\.go$/u, ".templ");
        requireProof(files.has(source));
        const { stdout } = await run(
          "/usr/bin/bwrap",
          [...mounts, "--ro-bind", `${dir}/templ`, "/templ", "--", "/templ", "generate", "-f", source, "-stdout"],
          options,
        );
        requireProof(files.get(file)?.equals(stdout));
        await writeFile(`${work}/${file}`, stdout, { flag: "wx" });
      },
    );
  }
  if (!conflicts.includes(css)) return;
  const out = `${dir}/output`;
  await writeFile(out, "", { flag: "wx" });
  const { stderr } = await run(
    "/usr/bin/bwrap",
    [
      ...mounts,
      ...libraries,
      "--ro-bind",
      "/usr/lib/ld-linux-x86-64.so.2",
      "/lib64/ld-linux-x86-64.so.2",
      "--ro-bind",
      "/usr/bin/tailwindcss",
      "/tailwindcss",
      "--bind",
      out,
      "/out.css",
      "--",
      "/tailwindcss",
      "-i",
      "views/static/css/main.css",
      "-o",
      "/out.css",
      "--minify",
    ],
    options,
  );
  const expected = files.get(css);
  requireProof(
    stderr.toString().startsWith("≈ tailwindcss v4.3.5\n") && expected && expected.length === (await stat(out)).size,
  );
  requireProof(expected.equals(await readFile(out)));
}

export class Replays {
  private compiler?: Promise<Buffer>;
  private pending = new Map<string, Promise<void>>();
  constructor(private verified: Set<string>) {}

  private async snapshot(repo: Repo, hash: string, side: Tree, conflicts: string[]) {
    const key = [hash, ...conflicts].join(":");
    if (this.verified.has(key)) return;
    if (!this.pending.has(key)) {
      requireProof(this.pending.size < 48);
      this.pending.set(key, this.build(repo, side, conflicts));
    }
    await this.pending.get(key);
    this.verified.add(key);
  }

  private async build(repo: Repo, side: Tree, conflicts: string[]) {
    const expected = new Set(conflicts.flatMap((file) => [file, file.replace(/_templ\.go$/u, ".templ")]));
    const inputs = [...side].filter(([file]) => (conflicts.includes(css) ? input.test(file) : expected.has(file)));
    requireProof(inputs.length <= 256 && inputs.every(([, entry]) => entry.startsWith("100644 ")));
    const bytes = await batch(
      repo,
      "blob",
      inputs.map(([, entry]) => entry.slice(7)),
    );
    const files = new Map(inputs.map(([file], i) => [file, bytes[i]]));
    const needsTempl = conflicts.some((file) => file !== css);
    const binary = needsTempl ? await (this.compiler ??= compiler(repo.signal)) : undefined;
    await regenerate(repo, files, conflicts, binary);
  }

  async verify(repo: Repo, { target, tip }: { target: string; tip: string }, removed: () => Promise<boolean>) {
    if (!(await removed())) return false;
    await clean(repo, lab, target);
    const chain = await pairs(repo, tip, target);
    const rebuilt = await Array.fromAsync(chain, async ({ old, current }) => {
      const result = await compare(repo, old, current, lab);
      if (!result) return false;
      const { original, landed, conflicts } = result;
      await this.snapshot(repo, old.hash, original, conflicts);
      await this.snapshot(repo, current.hash, landed, conflicts);
      return true;
    });
    await clean(repo, lab, target);
    return rebuilt.some(Boolean) && removed();
  }
}
