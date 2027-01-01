import path from "node:path";
import { home, within } from "../guard/paths.ts";
import { usesCleanup } from "../guard/policy.ts";
import { vault } from "./archive.ts";
import { check, exists } from "./git.ts";
import { verifyRegistered } from "./legacy.ts";
import { attachment, conflicts, type Copy, locked, maintains, pending, roster, type Save, version } from "./owners.ts";
import { archived, remove, type Removal } from "./remove.ts";
import { edited, mergedInto, snapshot } from "./snapshot.ts";
import type { Call, Input, Job } from "./tool.ts";

export function label(item: Copy) {
  const { checkout, repo, branch } = item.target;
  const project = within(repo, home) ? `~/${path.relative(home, repo)}` : repo;
  if (!checkout) return `local branch ${branch} in ${project}`;
  const folder = path.basename(checkout);
  if (item.keep.includes("branch")) return `${project} checkout ${folder} (keep ${branch})`;
  return `${project}: ${branch} branch and ${folder === branch ? "checkout" : `checkout ${folder}`}`;
}

export function clear(args: Omit<Removal, "proof" | "selected">, message: string) {
  const { file, item, snap } = args;
  check(snap.merged, "Only clean merged copies can be removed automatically.");
  const release = {
    snapshot: version(item, snap),
    line: `${label(item)} at ${snap.tip.slice(0, 12)}: ${mergedInto(snap)}.`,
    message,
  };
  return remove({
    ...args,
    item: { ...item, release },
    proof(current) {
      check(current.merged, "Landing changed.");
      if (item.legacy) verifyRegistered(file, item, current);
    },
  });
}

export async function sweep(call: Call, input: Input, items: Copy[], save: Save) {
  const { owner, file, turn } = call;
  check(maintains(roster(file), owner), "Sweep requires an active Maintainer.");
  const { repo, branch, checkout } = input;
  check(repo && branch && usesCleanup(repo), "Sweep needs a covered personal repository and branch.");
  const target = { repo, branch, checkout };
  check(!conflicts(items, target).length, "Already recorded. Check keeps and resolve by id.");
  check(
    !items.some(
      (item) =>
        item.receipt && item.target.repo === repo && item.target.branch === branch && item.keep.includes("branch"),
    ),
    "Branch explicitly kept.",
  );
  const snap = await snapshot(target);
  const item: Copy = {
    id: crypto.randomUUID(),
    target,
    owner,
    creator: owner,
    base: snap.tip,
    at: Date.now(),
    main: snap.main,
    generation: snap.generation,
    ...attachment(target, snap),
    keep: [],
    transfers: [],
  };
  return clear({ file, item, snap, turn, save, ownerState: "sweep" }, call.message);
}

export type Landing = Pick<Job, "file" | "message" | "cancelled"> & {
  repo: string;
  branch: string;
  tip: string;
  root: string;
};

function cleaned({ target: { branch, checkout }, keep }: Copy) {
  if (keep.includes("branch")) return `Cleaned up the worktree; kept ${branch}.`;
  return `Cleaned up ${branch}${checkout ? " and its worktree" : ""}.`;
}

export function landed({ file, message, repo, branch, tip, root, cancelled }: Landing) {
  const turn = () => check(!Atomics.load(cancelled, 0), "Cleanup interrupted.");
  return locked(file, repo, async (items, save) => {
    const matches = conflicts(items, { repo, branch });
    const previous = (matches.length ? matches : items).findLast(
      (item) => item.target.repo === repo && item.target.branch === branch && archived(file, item, tip),
    );
    if (previous) {
      const note = cleaned(previous);
      return previous.receipt ? note : `${note} Run reconcile ${previous.id} to finish recording the receipt.`;
    }
    check(matches.length === 1, "Expected one live cleanup record.");
    const [item] = matches;
    check(!exists(`${vault(file)}/${item.id}`), `Reconcile interrupted archive ${item.id} first.`);
    check(!pending(item), "A handoff is pending.");
    check(!item.keep.includes("checkout"), "Checkout explicitly retained.");
    const snap = await snapshot(item.target);
    check(snap.tip === tip, "The approved branch tip moved.");
    check(!edited(snap.copy), "The checkout is dirty.");
    const ownerState = item.owner === root ? "either" : "closed";
    await clear({ file, item, snap, turn, save, ownerState }, message);
    return cleaned(item);
  });
}
