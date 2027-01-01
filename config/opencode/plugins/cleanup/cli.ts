import { readdirSync, statfsSync } from "node:fs";
import path from "node:path";
import { located } from "../sessions/path.ts";
import { key, privateDir, restore, saved, vault } from "./archive.ts";
import { check, exists, text as read, type Target } from "./git.ts";
import { register } from "./legacy.ts";
import { closed, copies, kept as retained, live, locked, pending, roster } from "./owners.ts";
import { reconcile } from "./remove.ts";
import { snapshot } from "./snapshot.ts";

function archives(file: string) {
  const root = vault(file);
  if (!exists(root)) return [];
  privateDir(root);
  return readdirSync(root)
    .filter((id) => key.test(id))
    .map((id) => {
      const dir = path.join(root, id);
      try {
        const {
          at,
          item: { target, owner },
          snapshot: snap,
        } = saved(dir);
        const receipt = exists(`${dir}/receipt.json`) ? JSON.parse(read(`${dir}/receipt.json`)) : undefined;
        return {
          id,
          at,
          owner,
          repo: target.repo,
          branch: target.branch,
          checkout: target.checkout,
          tip: snap.tip,
          merged: snap.merged,
          removed: !!receipt,
          removedAt: receipt?.at,
          pending: receipt?.temporary && ["original", "admin", "gitfile"].some((name) => exists(`${dir}/${name}`)),
        };
      } catch {
        return { id, removed: false as const, incomplete: true };
      }
    });
}

function daily(file: string) {
  const { roots, sessions, used } = roster(file);
  const remaining = copies(file).filter(live);
  const kept = remaining.filter(retained);
  const waiting = remaining.filter(
    (item) =>
      !kept.includes(item) &&
      (item.release?.to ||
        closed(roots.get(item.owner)) ||
        !roots.has(item.owner) ||
        (pending(item) && closed(roots.get(pending(item)!.to)))),
  );
  const legacy = new Map<string, Set<string>>();
  const registered = new Set(remaining.map((item) => item.target.checkout));
  const locations = sessions.flatMap(({ root, directory, cwd }) => [
    { root, dir: directory },
    { root, dir: cwd },
  ]);
  for (const { root, dir } of [...used, ...locations]) {
    if (!dir || !closed(roots.get(root))) continue;
    const checkout = dir.match(/^\/.*?\/\.worktrees\/[^/]+/u)?.[0];
    if (!checkout || registered.has(checkout) || !exists(checkout)) continue;
    const names = legacy.get(checkout) ?? new Set<string>();
    legacy.set(checkout, names.add(root));
  }
  const { blocks, bfree, bavail } = statfsSync(file);
  const percent = (100 * (blocks - bfree)) / (blocks - bfree + bavail);
  const all = archives(file);
  const cutoff = Date.now() - 30 * 86_400_000;
  return {
    waiting,
    kept,
    legacy: [...legacy].map(([checkout, seen]) => ({ checkout, seen: [...seen] })),
    interrupted: all
      .filter((row) => !row.removed || row.pending || remaining.some((item) => row.id === item.id))
      .map((row) => Object.assign(row, { next: `reconcile ${row.id}` })),
    percent,
    review: all
      .filter(
        (row) =>
          percent >= 80 &&
          row.removed &&
          !row.pending &&
          row.merged &&
          row.removedAt <= cutoff &&
          !remaining.some((item) => item.id === row.id),
      )
      .map((row) => Object.assign(row, { duplicate: "unverified" })),
    retained: all.filter((row) => row.removed && !row.merged),
  };
}

async function inspect(file: string, args: string[]) {
  const [repo, branch, dir, owner, creation, what, handoff] = args;
  const target = { repo, branch, checkout: dir === "-" ? undefined : dir };
  if (args.length === 3) return { target, snap: await snapshot(target) };
  check(path.basename(dir) === dir && dir !== "-", "Pass the folder name under REPO/.worktrees.");
  target.checkout = `${repo}/.worktrees/${dir}`;
  check(what === "checkout" || what === "both", "Choose checkout or both.");
  const { item, tip, visitors } = await register(file, owner, copies(file), {
    action: "register",
    ...target,
    creation,
    what,
    handoff,
  });
  return {
    registrable: true,
    eligible: visitors.length === 0,
    visitors,
    target,
    tip,
    owner,
    creator: item.creator,
    keep: item.keep,
    proof: item.legacy,
  };
}

async function resume(file: string, id: string) {
  const prior = copies(file).find((entry) => entry.id === id);
  check(prior && key.test(id), "Unknown cleanup intent.");
  return locked(file, prior.target.repo, async (items, save) => {
    const item = items.find((entry) => entry.id === id);
    check(item, "No matching cleanup intent.");
    check(exists(`${vault(file)}/${id}`), "No interrupted archive.");
    const completed = await reconcile(file, item, save);
    return completed ? { ...completed, receipt: id } : { id, removed: false };
  });
}

async function run(file: string, command: string, args: string[]) {
  if (command === "daily" && !args.length) return daily(file);
  if (command === "review" && args.length <= 2) {
    const matches = (target: Partial<Target> & { id?: string }) =>
      (!args[0] || target.repo === args[0]) && (!args[1] || target.branch === args[1]);
    return { copies: copies(file).filter(({ target }) => matches(target)), archives: archives(file).filter(matches) };
  }
  if (command === "restore" && args.length === 2) return restore(file, args[0], args[1]);
  if (command === "reconcile" && args.length === 1) return resume(file, args[0]);
  if (command === "inspect" && [3, 6, 7].includes(args.length)) return inspect(file, args);
  throw new Error(
    "Use daily | review [REPO [BRANCH]] | inspect REPO BRANCH CHECKOUT|- | inspect REPO BRANCH FOLDER OWNER CREATION checkout|both [HANDOFF] | reconcile ARCHIVE | restore ARCHIVE DEST.",
  );
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await run(located("latest"), process.argv[2], process.argv.slice(3))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Cleanup failed.");
    process.exitCode = 1;
  }
}
