import { readdirSync, statfsSync } from "node:fs";
import path from "node:path";
import { located } from "../sessions/path.ts";
import { key, privateDir, restore, saved, vault } from "./archive.ts";
import { check, exists, ref, text as read, type Target } from "./git.ts";
import {
  approval,
  available,
  birth,
  closed,
  copies,
  type Copy,
  evidence,
  live,
  locked,
  pending,
  roster,
  version,
} from "./owners.ts";
import { eligible, reconcile, remove } from "./remove.ts";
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
        };
      } catch {
        return { id, removed: false as const, incomplete: true };
      }
    });
}

function daily(file: string) {
  const { roots, sessions, used } = roster(file);
  const remaining = copies(file).filter(live);
  const kept = remaining.filter(
    ({ keep, target }) => keep.includes("checkout") || (!target.checkout && keep.includes("branch")),
  );
  const waiting = remaining.filter(
    (item) =>
      !kept.includes(item) &&
      (closed(roots.get(item.owner)) ||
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
      .filter((row) => !row.removed || remaining.some((item) => row.id === item.id))
      .map((row) => Object.assign(row, { next: `reconcile ${row.id}` })),
    percent,
    review: all
      .filter(
        (row) =>
          percent >= 80 &&
          row.removed &&
          row.merged &&
          row.removedAt <= cutoff &&
          !remaining.some((item) => item.id === row.id),
      )
      .map((row) => Object.assign(row, { duplicate: "unverified" })),
    retained: all.filter((row) => row.removed && !row.merged),
  };
}

async function inspect(file: string, target: Target, owner?: string, message?: string) {
  const snap = await snapshot(target);
  if (!owner || !message)
    return { target, snap, blocked: "Need an owner and a prior release message for a legacy pilot." };
  const { repo, branch, checkout } = target;
  check(checkout && snap.merged && !snap.copy?.generated.length, "Pilot requires one clean merged linked checkout.");
  check(snap.creation, "Pilot needs the original branch creation record.");
  const at = Math.max(birth(`${repo}/.git/logs/${ref(branch)}`), birth(`${checkout}/.git`));
  const item: Copy = {
    id: snap.generation.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5"),
    pilot: true,
    target,
    creator: owner,
    owner,
    at,
    main: snap.main,
    base: snap.creation.to,
    generation: snap.generation,
    keep: [],
    transfers: [],
  };
  eligible(item, snap);
  available(file, item, true);
  const mail = evidence(file, item, snap, { decision: message });
  const snapshotID = version(item, snap);
  const text = `Archive and remove ${path.basename(repo)} checkout ${path.basename(checkout)} and local branch ${branch}? Both are clean and merged into ${snap.main}.`;
  const context = `One pilot. Confirm that the owner released both copies. The private archive keeps the history and files.\n${mail}\nOwner: ${owner}. Message: ${message}. Snapshot: ${snapshotID}.`;
  check(text.length <= 500 && context.length <= 1500, "Release evidence exceeds pilot card bounds.");
  item.release = { snapshot: snapshotID, message, line: text };
  return { item, snap, text, context };
}

async function resume(file: string, id: string) {
  const prior = copies(file).find((entry) => entry.id === id);
  check(prior && key.test(id), "Unknown cleanup intent.");
  return locked(file, prior.target.repo, async (items, save) => {
    const item = items.find((entry) => entry.id === id);
    check(item, "No matching cleanup intent.");
    if (item.receipt) return { receipt: item.receipt };
    check(exists(`${vault(file)}/${id}`), "No interrupted archive.");
    return (await reconcile(file, item, save)) ?? { id, removed: false };
  });
}

async function pilot(file: string, args: string[]) {
  const [repo, branch, dir, owner, message, question] = args;
  const target = { repo, branch, checkout: dir === "-" ? undefined : dir };
  const same = (other: Copy) =>
    live(other) &&
    (!other.pilot || exists(`${vault(file)}/${other.id}`)) &&
    other.target.repo === repo &&
    (other.target.branch === branch || (target.checkout && other.target.checkout === target.checkout));
  if (!question) {
    check(!owner || !copies(file).some(same), "Tracked copy: use the owner's cleanup tool.");
    return inspect(file, target, owner, message);
  }
  return locked(file, repo, async (items, save) => {
    check(!items.some(same), "This is not an untracked legacy copy.");
    const { item, snap, text, context } = await inspect(file, target, owner, message);
    check(item && text && context, "Need a verified release.");
    const turn = () => approval(file, question, text, context);
    return remove({ file, item, snap, proof: async () => turn(), turn, afterClose: true, save });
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
  if ((command === "inspect" && [3, 5].includes(args.length)) || (command === "pilot" && args.length === 6))
    return pilot(file, args);
  throw new Error(
    "Use daily | review [REPO [BRANCH]] | inspect REPO BRANCH CHECKOUT|- [OWNER MESSAGE] | pilot REPO BRANCH CHECKOUT OWNER MESSAGE QUESTION | reconcile ARCHIVE | restore ARCHIVE DEST.",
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
