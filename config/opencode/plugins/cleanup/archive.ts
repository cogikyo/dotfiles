import {
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { exposes, temp, within } from "../guard/paths.ts";
import { check, digest, exists, git, hash, invoke, oid, stamp, text } from "./git.ts";
import type { Copy } from "./owners.ts";
import { restoreDisk, saveDisk, index, undo, type Snapshot } from "./snapshot.ts";

export const key = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const vault = (file: string) => `${file}.cleanup`;

export function privateDir(dir: string) {
  stamp(dir);
  const s = lstatSync(dir);
  check(s.isDirectory() && s.uid === process.getuid?.() && !(s.mode & 0o077), `Need a private directory: ${dir}`);
}

export function prepare(file: string) {
  const dir = vault(file);
  check(path.isAbsolute(file) && !within(dir, "/var/tmp"), "Need a persistent local database.");
  for (let at = path.dirname(dir); at !== "/"; at = path.dirname(at))
    check(!exists(path.join(at, ".git")), "Keep the archive outside Git repositories.");
  stamp(file);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  privateDir(dir);
  return dir;
}

export function sync(name: string) {
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function atomic(dir: string, name: string, data: string) {
  const next = `${dir}/${name}-${crypto.randomUUID()}`;
  writeFileSync(next, data, { flag: "wx", mode: 0o600, flush: true });
  renameSync(next, `${dir}/${name}`);
  sync(dir);
}

function flush(dir: string) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(dir, item.name);
    if (item.isDirectory()) flush(name);
    else if (item.isFile()) sync(name);
  }
  sync(dir);
}

export type Image = {
  id: string;
  at: number;
  item: Copy;
  snapshot: Snapshot;
  project: string;
  checkout?: string;
  admin?: string;
};

const read = (dir: string) => {
  privateDir(dir);
  const image: Image = JSON.parse(text(`${dir}/image.json`));
  check(
    key.test(image.id) &&
      dir.endsWith(`/${image.id}`) &&
      image.id === image.item.id &&
      image.item.release &&
      /^[a-f0-9]{64}$/u.test(image.project) &&
      oid.test(image.snapshot.tip),
    "Invalid archive.",
  );
  return image;
};

export function saved(dir: string) {
  const image = read(dir);
  check(text(`${dir}/verified`) === digest(image), "Archive not verified.");
  return image;
}

function copy(src: string, dest: string) {
  stamp(src);
  copyFileSync(src, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}

const prefix = (id: string) => `refs/cleanup/${id}`;
const store = (dir: string, project: string) => path.join(path.dirname(dir), `${project}.git`);
const fetchArgs = [
  "-c",
  "core.fsync=all",
  "-c",
  "transfer.fsckObjects=true",
  "fetch",
  "--no-write-fetch-head",
  "--no-tags",
  "--no-auto-maintenance",
  "--no-recurse-submodules",
  "--atomic",
  "--quiet",
];

function objects(snapshot: Snapshot) {
  return [...new Set([...snapshot.logbook, ...snapshot.extra, ...(snapshot.copy?.blobs ?? [])])];
}

function pins({ id, snapshot }: Image) {
  return objects(snapshot).map((object, i) => `${object}:${prefix(id)}/${i}`);
}

export async function checkOriginal(image: Image) {
  const { repo } = image.item.target;
  try {
    check(image.project === digest([repo, stamp(`${repo}/.git`)]), "Project changed.");
    check(!exists(`${repo}/.git/objects/info/alternates`), "Original borrows objects.");
    await invoke(repo, ["rev-list", "--quiet", "--objects", "--stdin"], `${objects(image.snapshot).join("\n")}\n`);
  } catch (cause) {
    throw new Error(`Cannot verify the original Git objects. Use restore ${image.id} with a fresh destination.`, {
      cause,
    });
  }
}

async function checkPins(repo: string, image: Image) {
  const found = await git(repo, "for-each-ref", "--format=%(objectname):%(refname)", prefix(image.id));
  check(found.split("\n").toSorted().join("\n") === pins(image).toSorted().join("\n"), "Archive history pins changed.");
}

async function pin(dir: string, image: Image) {
  const repo = store(dir, image.project);
  if (!exists(repo)) {
    mkdirSync(repo, { mode: 0o700 });
    sync(path.dirname(dir));
  }
  privateDir(repo);
  if (!exists(`${repo}/HEAD`)) await git(repo, "init", "--quiet", "--bare", "--template=", "--object-format=sha1");
  check(
    !exists(`${repo}/objects/info/alternates`) && !(await git(repo, "remote")),
    "Unexpected private object store configuration.",
  );
  await invoke(repo, [...fetchArgs, "--stdin", image.item.target.repo], `${pins(image).join("\n")}\n`);
  await checkPins(repo, image);
  sync(repo);
}

export async function discard(file: string, item: Copy) {
  const dir = path.join(vault(file), item.id);
  if (!exists(dir)) return;
  privateDir(dir);
  const empty = () =>
    check(
      !["original", "admin", "gitfile", "receipt.json"].some((name) => exists(path.join(dir, name))),
      "Archive contains the original. Reconcile it first.",
    );
  empty();
  if (exists(`${dir}/image.json`)) {
    const image = read(dir);
    check(image.item.generation === item.generation, "Different archive generation.");
    const repo = store(dir, image.project);
    const verified = `${dir}/verified`;
    const retiring = `${dir}/discarding`;
    let deletes = "";
    if (exists(`${repo}/HEAD`)) {
      privateDir(repo);
      deletes = await git(repo, "for-each-ref", "--format=delete %(refname) %(objectname)", prefix(image.id));
    }
    if (exists(retiring)) {
      if (deletes) {
        await checkPins(repo, image);
        renameSync(retiring, verified);
        sync(dir);
      } else await checkOriginal(image);
    }
    if (exists(verified)) {
      check(text(verified) === digest(image), "Archive not verified.");
      await checkOriginal(image);
      empty();
      renameSync(verified, retiring);
      sync(dir);
    }
    if (deletes) await invoke(repo, ["update-ref", "--no-deref", "--stdin"], `${deletes}\n`);
  }
  empty();
  rmSync(dir, { recursive: true });
  sync(vault(file));
}

async function recover(dir: string, dest: string, image: Image) {
  const { tip, copy: tree } = image.snapshot;
  const repo = store(dir, image.project);
  privateDir(repo);
  check(!exists(`${repo}/objects/info/alternates`), "Archive relies on borrowed objects.");
  await checkPins(repo, image);
  await git(dest, "init", "--quiet", "--template=", "--object-format=sha1");
  const refs = prefix(image.id);
  await git(dest, ...fetchArgs, repo, `${refs}/*:${refs}/*`);
  await checkPins(dest, image);
  await git(dest, "update-ref", "--no-deref", "HEAD", tip);
  if (tree) {
    const file = `${dest}/.git/index`;
    copy(`${dir}/index`, file);
    check(
      hash(readFileSync(file)) === tree.index &&
        hash(await index(dest)) === tree.stage &&
        hash(await undo(dest)) === tree.undo,
      "Index did not restore.",
    );
    await restoreDisk(dir, dest, tree);
  } else {
    await git(dest, "read-tree", "--reset", "-u", tip);
    check(!(await git(dest, "status", "--porcelain=v1", "-z")), "Branch did not restore cleanly.");
  }
  await git(dest, "fsck", "--full", "--no-progress", "--no-dangling");
  check((await git(dest, "rev-parse", "--verify", "HEAD^{commit}")) === tip, "Tip did not restore.");
}

export async function restore(file: string, id: string, dest: string) {
  check(key.test(id), "Use an archive ID.");
  const root = vault(file);
  privateDir(root);
  check(
    path.resolve(dest) === dest && !exists(dest) && !within(dest, root) && !exposes(dest),
    "Use a fresh absolute destination outside the archive.",
  );
  stamp(path.dirname(dest));
  for (let at = path.dirname(dest); at !== "/"; at = path.dirname(at))
    check(!exists(path.join(at, ".git")), "Restore outside existing checkouts.");
  const dir = path.join(root, id);
  const image = saved(dir);
  mkdirSync(dest, { mode: 0o700 });
  await recover(dir, dest, image);
  return { dest, tip: image.snapshot.tip, branch: image.item.target.branch, detached: true, history: prefix(id) };
}

export async function archive(file: string, item: Copy, snapshot: Snapshot) {
  const { id, target } = item;
  check(key.test(id) && item.release, "Need a recorded release.");
  const root = prepare(file);
  check(
    !within(root, "/tmp") || (within(root, temp) && within(target.repo, temp)),
    "Need a durable archive outside temporary storage.",
  );
  const dir = path.join(root, id);
  const project = digest([target.repo, stamp(`${target.repo}/.git`)]);
  const image: Image = {
    id,
    at: Date.now(),
    item,
    snapshot,
    project,
    checkout: target.checkout && stamp(target.checkout),
    admin: snapshot.admin && stamp(snapshot.admin),
  };
  mkdirSync(dir, { mode: 0o700 });
  sync(root);
  atomic(dir, "image.json", JSON.stringify(image));
  await pin(dir, image);
  if (snapshot.copy && target.checkout) {
    copy(`${snapshot.admin}/index`, `${dir}/index`);
    saveDisk(target.checkout, dir, snapshot.copy);
  }
  flush(dir);
  const proof = mkdtempSync(`${dir}/proof-`);
  try {
    await recover(dir, proof, read(dir));
  } finally {
    rmSync(proof, { recursive: true });
  }
  atomic(dir, "verified", digest(image));
  saved(dir);
  return { dir, id };
}
