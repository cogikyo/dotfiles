import { $ } from "bun";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const live = path.join(homedir(), "dotfiles");
export const scratch = "/tmp/opencode/agent-evals";

type Spec = { from: string; patch?: string; cogikyo?: string };
export type Copy = {
  id: string;
  dir: string;
  cogikyo: string;
  tree: string;
  from: string;
  commit?: string;
  patch?: string;
};

const extracted = ["agents", "collab", "commands", "plugins", "skills", "opencode.json"];

function shapes(file: string) {
  if (path.basename(file) === "AGENTS.md") return true;
  const [config, app, part] = file.split("/");
  if (config !== "config" || app !== "opencode" || !part || !extracted.includes(part)) return false;
  return !/\.test\.tsx?$|\/tui\.tsx?$/.test(file);
}

async function hash(roots: [dir: string, wanted: (file: string) => boolean][]) {
  const digest = createHash("sha256");
  for (const [dir, wanted] of roots) {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
      .filter(wanted)
      .toSorted();
    for (const file of files)
      digest
        .update(`${file}\0`)
        .update(await readFile(path.join(dir, file)))
        .update("\0");
  }
  return digest.digest("hex").slice(0, 10);
}

async function extract(from: string, target: string) {
  if (!existsSync(from)) {
    const found = await $`git -C ${live} rev-parse --verify --quiet ${`${from}^{commit}`}`.quiet().nothrow().text();
    const commit = found.trim();
    if (!commit) throw new Error(`copy: ${from} is neither a directory nor a commit in ${live}`);
    await $`git -C ${live} archive ${commit} | tar -x -C ${target}`.quiet();
    return commit;
  }
  const source = path.resolve(from);
  const top = await $`git -C ${source} rev-parse --show-toplevel`.quiet().nothrow().text();
  if (top.trim() !== source) {
    await $`tar -c -C ${source} --exclude=.git --exclude=.worktrees --exclude=node_modules . | tar -x -C ${target}`.quiet();
    return undefined;
  }
  const listed = await $`git -C ${source} ls-files -z --cached --others --exclude-standard`.quiet().text();
  const files = [...new Set(listed.split("\0"))].filter(
    (file) =>
      file && path.basename(file) !== "node_modules" && lstatSync(path.join(source, file), { throwIfNoEntry: false }),
  );
  await $`tar -c -C ${source} --null -T - < ${Buffer.from(files.join("\0"))} | tar -x -C ${target}`.quiet();
  return undefined;
}

export async function materialize({ from, patch, cogikyo = path.join(homedir(), "cogikyo") }: Spec): Promise<Copy> {
  const copies = path.join(scratch, "copies");
  await mkdir(copies, { recursive: true });
  const draft = await mkdtemp(path.join(copies, ".draft-"));
  const [dotfiles, frozen] = [path.join(draft, "dotfiles"), path.join(draft, "cogikyo")];
  try {
    await mkdir(dotfiles);
    const commit = await extract(from, dotfiles);
    if (!existsSync(path.join(dotfiles, "config/opencode/opencode.json")))
      throw new Error(`copy: ${from} holds no config/opencode/opencode.json`);
    await $`git init -q -b master`.cwd(dotfiles).quiet();
    if (patch) await $`git apply ${path.resolve(patch)}`.cwd(dotfiles).quiet();
    for (const mount of ["config/opencode/node_modules", ".worktrees"])
      await mkdir(path.join(dotfiles, mount), { recursive: true });
    await $`git add -A && git -c user.name=Cullyn -c user.email=cullyn@localhost -c commit.gpgsign=false commit -q --no-verify -m "Dotfiles"`
      .cwd(dotfiles)
      .quiet();
    for (const part of ["skills", "AGENTS.md"])
      await cp(path.join(cogikyo, part), path.join(frozen, part), { recursive: true, dereference: true });
    const [id, tree] = await Promise.all([
      hash([
        [dotfiles, shapes],
        [frozen, () => true],
      ]),
      $`git rev-parse ${"HEAD^{tree}"}`.cwd(dotfiles).quiet().text(),
    ]);
    const kept = path.join(copies, `${id}-${tree.slice(0, 8)}`);
    if (!existsSync(kept))
      await rename(draft, kept).catch((error: unknown) => {
        if (!existsSync(kept)) throw error;
      });
    const dir = path.join(kept, "dotfiles");
    return { id, dir, cogikyo: path.join(kept, "cogikyo"), tree: tree.trim(), from, commit, patch };
  } finally {
    await rm(draft, { recursive: true, force: true });
  }
}
