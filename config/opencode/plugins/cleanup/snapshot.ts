import { Option, Schema } from "effect";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { screen } from "../guard/paths.ts";
import {
  check,
  decode,
  digest,
  entries,
  git,
  hash,
  identity,
  invoke,
  raw as bytes,
  stamp,
  text,
  type Target,
} from "./git.ts";

type Item = { name: string; kind: "file" | "link" | "dir"; mode: number; object?: string; hash?: string };
const sensitive =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|id_(?:rsa|ed25519)|(?:auth|credentials?|secrets?)(?:\.(?:ya?ml|json|toml|txt|env))?|[^/]+\.(?:pem|key|p12|pfx|jks|kdbx))$/iu;
const publicName = /(?:^|\/)(?:credentials\.json|(?![^/]*(?:private|secret|key))[^/]+\.pem)$/iu;
const secret =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:^|\n|[{,])\s*["']?[\w-]*(?:password|api[_-]?key|secret|token)["']?\s*[:=]\s*["']?[^\s"']{6}|(?:ghp_|github_pat_|sk-)[\w-]{24,}/iu;
const pemData = /[a-z0-9+/]{64}|-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/iu;
const keySource = Schema.decodeUnknownOption(
  Schema.Struct({
    kind: Schema.Literal("issued"),
    prefix: Schema.Array(Schema.String.check(Schema.isPattern(/^-----BEGIN (?:EC |RSA )?PRIVATE KEY-----$/u))),
    format: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^\r\n]*$/u))),
  }),
  { onExcessProperty: "error" },
);
const unicode = (file: string) => decode(readlinkSync(file, { encoding: "buffer" }));
const blob = (b: Buffer) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const type = (stat: ReturnType<typeof lstatSync>) =>
  stat?.isDirectory() ? "dir" : stat?.isSymbolicLink() ? "link" : "file";

function content(file: string, kind: Item["kind"]) {
  return kind === "link" ? Buffer.from(unicode(file)) : readFileSync(file);
}

function safeManifest(raw: string) {
  if (!secret.test(raw)) return true;
  if (pemData.test(raw)) return false;
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return false;
  }
  if (manifest?.version !== 1 || !Array.isArray(manifest.credentials)) return false;
  const space = raw.includes("\n") ? 2 : undefined;
  if (JSON.stringify(manifest, null, space) !== raw) return false;
  for (const item of manifest.credentials) if (Option.isSome(keySource(item?.source))) item.source.prefix = [];
  return !secret.test(JSON.stringify(manifest, null, space));
}

type Tracked = { name: string; oid: string; stat: string };

function fileStat(file: string) {
  const s = lstatSync(file, { bigint: true });
  return [s.ctimeNs, s.mtimeNs, s.ino & 0xffffffffn, s.size].join(":");
}

function walk(root: string, trusted: Tracked[], restored = false) {
  stamp(root);
  const items: Item[] = [];
  const clocks: string[] = [];
  const hidden = screen();
  const device = lstatSync(root).dev;
  let latest = lstatSync(root).ctimeMs;
  function visit(dir: string) {
    const names = readdirSync(path.join(root, dir), { encoding: "buffer" }).map(decode).toSorted();
    check(!names.includes("HEAD") || !names.includes("objects"), `Possible nested repository: ${dir}`);
    for (const part of names) {
      if (dir === "" && part === ".git") continue;
      const name = path.join(dir, part);
      check(part.toLowerCase() !== ".git" && part !== ".gitmodules", "Nested repository or submodule.");
      const file = path.join(root, name);
      check(!hidden(file), "A protected path needs review.");
      const stat = lstatSync(file);
      check(stat.dev === device && stat.uid === process.getuid?.(), `Other owner or device: ${name}`);
      const mode = stat.mode & 0o7777;
      check(mode <= 0o777, `Special permissions: ${name}`);
      const kind = type(stat);
      clocks.push(`${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}:${stat.mtimeMs}`);
      latest = Math.max(latest, stat.ctimeMs, stat.mtimeMs);
      if (kind === "dir") {
        check((mode & 0o700) === 0o700, `Locked directory: ${name}`);
        items.push({ name, mode, kind });
        visit(name);
      } else {
        check((kind === "link" || stat.isFile()) && stat.nlink === 1, `Special or linked file: ${name}`);
        check(stat.size < 256 * 1024 * 1024, `Large file: ${name}`);
        if (sensitive.test(name)) {
          const entry = trusted.find((v) => v.name === name);
          check(
            entry &&
              kind === "file" &&
              (restored ? blob(readFileSync(file)) === entry.oid : fileStat(file) === entry.stat),
            `Changed or potentially sensitive file: ${name}`,
          );
          items.push({ name, kind, mode, object: entry.oid });
          continue;
        }
        const data = content(file, kind);
        items.push({ name, kind, mode, hash: hash(data), object: blob(data) });
      }
    }
  }
  visit("");
  return { items, latest, clocks: digest(clocks) };
}

type Version = { mode: string; oid: string };

function files(raw: string) {
  const out = new Map<string, Version>();
  for (const line of entries(raw)) {
    const match = /^(100644|100755|120000) (?:blob )?([0-9a-f]{40})(?: 0)?\t(.+)$/su.exec(line);
    check(match, "Submodule, unmerged or unsupported index entry.");
    check(!out.has(match[3]), "Multiple stages for one file.");
    out.set(match[3], { mode: match[1], oid: match[2] });
  }
  return out;
}

const different = (a?: Version, b?: Version) => a?.mode !== b?.mode || a?.oid !== b?.oid;

function changes(a: Map<string, Version>, b: Map<string, Version>) {
  return [...new Set([...a.keys(), ...b.keys()])].filter((name) => different(a.get(name), b.get(name))).toSorted();
}

async function ignored(target: Target, staged: Map<string, Version>) {
  const { repo, checkout } = target;
  check(checkout, "Missing checkout.");
  const raw = await git(checkout, "ls-files", "--others", "--ignored", "--exclude-standard", "-z");
  const generated = new Set(entries(raw));
  const hidden = screen();
  for (const name of generated) {
    const file = path.join(checkout, name);
    check(!hidden(file), "A protected ignored path needs review.");
    if (
      path.basename(name) === "node_modules" &&
      lstatSync(file).isSymbolicLink() &&
      realpathSync(file) === path.join(repo, name)
    )
      continue;
    const pyc = /^(.*\/)?__pycache__\/([^/]+)\.cpython-\d+(?:\.opt-\d+)?\.pyc$/u.exec(name);
    check(
      pyc &&
        staged.has(`${pyc[1] ?? ""}${pyc[2]}.py`) &&
        lstatSync(file).isFile() &&
        lstatSync(file).size >= 4 &&
        readFileSync(file).readUInt16LE(2) === 0x0a0d,
      `Unclassified ignored data: ${name}`,
    );
  }
  const dirs = await git(checkout, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z");
  for (const name of entries(dirs))
    check(
      !name.endsWith("/") || [...generated].some((part) => part.startsWith(name)),
      `Unknown ignored directory: ${name}`,
    );
  return generated;
}

export const index = (dir: string) => git(dir, "ls-files", "--stage", "-z");
export const undo = (dir: string) => git(dir, "ls-files", "--resolve-undo", "-z");
type Work = NonNullable<Snapshot["copy"]>;

export function unchanged(dir: string, copy: Work) {
  const { items, clocks } = walk(dir, copy.trusted);
  return digest(items) === copy.disk && clocks === copy.clocks;
}

export function saveDisk(from: string, dir: string, copy: Work) {
  const { items } = walk(from, copy.trusted);
  check(digest(items) === copy.disk, "Disk image changed.");
  writeFileSync(`${dir}/tree.json`, JSON.stringify(items), { flag: "wx", mode: 0o600 });
  const delta = new Set([...copy.edits, ...copy.untracked, ...copy.generated]);
  for (const { name, kind } of items) {
    if (!delta.has(name) || kind === "dir") continue;
    const src = path.join(from, name);
    const dest = path.join(dir, hash(name));
    if (kind === "link") writeFileSync(dest, unicode(src), { flag: "wx", mode: 0o600 });
    else copyFileSync(src, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  }
}

export async function restoreDisk(dir: string, to: string, copy: Work) {
  const items: Item[] = JSON.parse(text(`${dir}/tree.json`));
  check(digest(items) === copy.disk, "Disk manifest changed.");
  const delta = new Set([...copy.edits, ...copy.untracked, ...copy.generated]);
  const tracked: string[] = [];
  for (const { name, kind } of items) {
    const dest = path.join(to, name);
    if (kind === "dir") mkdirSync(dest);
    else if (!delta.has(name)) tracked.push(name);
    else {
      const src = path.join(dir, hash(name));
      stamp(src);
      if (kind === "link") symlinkSync(text(src), dest);
      else copyFileSync(src, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
  }
  if (tracked.length) await invoke(to, ["checkout-index", "-z", "--stdin"], `${tracked.join("\0")}\0`);
  for (const { name, kind, mode } of items) if (kind !== "link") chmodSync(path.join(to, name), mode);
  check(digest(walk(to, copy.trusted, true).items) === copy.disk, "Disk bytes or modes did not restore.");
}

async function working(target: Target, admin: string, tip: string) {
  const dir = target.checkout!;
  const indexPath = `${admin}/index`;
  stamp(indexPath);
  const original = hash(readFileSync(indexPath));
  const head = files(await git(dir, "ls-tree", "-rz", tip));
  const raw = await index(dir);
  const staged = files(raw);
  const debug = await git(dir, "ls-files", "--debug", "-z");
  const flags = [
    ...debug.matchAll(
      /([^\0]+)\0  ctime: (\d+):(\d+)\n  mtime: (\d+):(\d+)\n  dev: \d+\tino: (\d+)\n  uid: \d+\tgid: \d+\n  size: (\d+)\tflags: (\w+)(?:\n|$)/gu,
    ),
  ];
  check(flags.length === staged.size && flags.every((row) => row[8] === "0"), "Unsupported index flags.");
  const trusted: Tracked[] = [];
  for (const [, name, cs, cn, ms, mn, ino, size] of flags) {
    if (!publicName.test(name)) continue;
    const entry = staged.get(name);
    check(entry && !different(entry, head.get(name)), `Check sensitive staged path: ${name}`);
    trusted.push({
      name,
      oid: entry.oid,
      stat: [cs + cn.padStart(9, "0"), ms + mn.padStart(9, "0"), ino, size].join(":"),
    });
  }
  const resolved = await undo(dir);
  const undoBlobs = entries(resolved).map((line) => {
    const match = /^(?:100644|100755|120000) ([0-9a-f]{40}) [123]\t(.+)$/su.exec(line);
    check(match && !sensitive.test(match[2]), "Unsupported resolve-undo state.");
    return match[1];
  });
  const generated = await ignored(target, staged);
  const { items, latest, clocks } = walk(dir, trusted);
  const work = new Map<string, Version>();
  for (const { name, kind, object, mode } of items) {
    if (!object || generated.has(name)) continue;
    const version = { mode: kind === "link" ? "120000" : mode & 0o111 ? "100755" : "100644", oid: object };
    if (different(head.get(name), version)) {
      check(!sensitive.test(name), `Check sensitive disk path: ${name}`);
      check(!secret.test(content(path.join(dir, name), kind).toString("utf8")), `Potential secret: ${name}`);
    }
    work.set(name, version);
  }
  const added = changes(head, staged);
  const extra = [...work.keys()].filter((name) => !staged.has(name));
  const edits = changes(staged, work).filter((name) => staged.has(name));
  const blobs = added.flatMap((name) => {
    const entry = staged.get(name);
    check(!sensitive.test(name), `Check potentially sensitive staged path: ${name}`);
    return entry ? [entry.oid] : [];
  });
  const pins = [...new Set([...blobs, ...undoBlobs])];
  const manifest = trusted.find(({ name }) => name === "credentials.json");
  if (manifest)
    check(safeManifest(await git(dir, "cat-file", "blob", manifest.oid)), "Potential secret in tracked content.");
  const checked = [...pins, ...trusted.filter((entry) => entry !== manifest).map(({ oid }) => oid)];
  if (checked.length) {
    const stagedBytes = await bytes(dir, ["cat-file", "--batch"], `${checked.join("\n")}\n`);
    check(!secret.test(stagedBytes.toString("utf8")), "Potential secret in tracked content.");
  }
  check(hash(readFileSync(indexPath)) === original, "Index changed during inspection.");
  return {
    index: original,
    stage: hash(raw),
    undo: hash(resolved),
    trusted,
    disk: digest(items),
    clocks,
    blobs: pins,
    latest: Math.max(latest, added.length ? lstatSync(indexPath).mtimeMs : 0),
    staged: added,
    edits,
    untracked: extra,
    generated: [...generated],
  };
}

export function edited(copy?: Awaited<ReturnType<typeof working>>) {
  return !!(copy?.staged.length || copy?.edits.length || copy?.untracked.length);
}

export async function snapshot(target: Target) {
  const current = await identity(target);
  const { tip, retained, admin } = current;
  const copy = admin ? await working(target, admin, tip) : undefined;
  if (!copy) {
    const tree = files(await git(target.repo, "ls-tree", "-rz", tip));
    for (const name of tree.keys())
      check(
        (!sensitive.test(name) || publicName.test(name)) && path.basename(name) !== ".gitmodules",
        `Check sensitive or nested branch content: ${name}`,
      );
  }
  const unique = (await git(target.repo, "rev-list", tip, "--not", retained)).split("\n").filter(Boolean);
  const committed = unique.length
    ? entries(
        await git(target.repo, "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", `${retained}...${tip}`),
      )
    : [];
  check(
    !committed.some((name) => sensitive.test(name) || path.basename(name) === ".gitmodules"),
    "Check sensitive or nested committed changes.",
  );
  const merged = !unique.length && !edited(copy);
  check(digest(current) === digest(await identity(target)), "Checkout or branch changed during inspection.");
  return { ...current, copy, merged, unique, committed };
}

export type Snapshot = Awaited<ReturnType<typeof snapshot>>;
