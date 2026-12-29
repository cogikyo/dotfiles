import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, readlinkSync, renameSync } from "node:fs";
import path from "node:path";
import { within } from "../guard/paths.ts";
import { opened } from "../mail/store.ts";
import { content } from "../sessions/query.ts";
import { archive, atomic, checkOriginal, discard, type Image, saved, sync, vault } from "./archive.ts";
import {
  branchLog,
  check,
  digest,
  entries,
  exists,
  git,
  hash,
  identity,
  paths,
  pinned,
  quiet,
  raw,
  ref,
  seal,
  stamp,
  text,
} from "./git.ts";
import {
  type Copy,
  evidence,
  fingerprint,
  occupants,
  pending,
  recorded,
  releaseBranch,
  roster,
  type Save,
  version,
  visitor,
} from "./owners.ts";
import { edited, snapshot, type Snapshot, unchanged } from "./snapshot.ts";
import type { Call } from "./tool.ts";

function processPaths(pid: string, locations: string[]) {
  const dir = `/proc/${pid}`;
  if (lstatSync(dir).uid !== process.getuid?.()) return;
  const used = (value: string) => locations.some((base) => within(value, base));
  const argv = entries(readFileSync(`${dir}/cmdline`, "utf8"));
  check(pid === String(process.pid) || !argv.some(used), `Process ${pid} names this checkout.`);
  check(!used(readlinkSync(`${dir}/cwd`)), `Process ${pid} is in this checkout.`);
  for (const fd of readdirSync(`${dir}/fd`)) {
    try {
      const name = readlinkSync(`${dir}/fd/${fd}`);
      check(!used(name), `Process ${pid} has a file open in this checkout.`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && ["ENOENT", "EACCES"].includes(String(error.code))))
        throw error;
    }
  }
}

function unused(checkout: string, admin: string) {
  check(process.platform === "linux" && process.getuid, "Cannot inspect local processes.");
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/u.test(pid)) continue;
    try {
      processPaths(pid, [checkout, admin]);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && ["ENOENT", "ESRCH", "EACCES"].includes(String(error.code))))
        throw error;
    }
  }
}

export async function leave({ file, owner, message, turn, signoff }: Call, item: Copy) {
  check(
    item.owner !== owner && !(item.legacy && item.creator === owner) && pending(item)?.to !== owner,
    "Owners, registered creators and pending handoff recipients cannot leave as visitors.",
  );
  check(!exists(`${vault(file)}/${item.id}`), "Reconcile the interrupted archive before leaving.");
  const current = await identity(item.target);
  recorded(item, current);
  unused(item.target.checkout!, current.admin!);
  const left = visitor(file, item, owner, message);
  turn();
  await signoff(left);
  return { left: left.dir };
}

function original(item: Copy, snap: Snapshot) {
  const proof = item.legacy!;
  check(
    item.target.checkout && snap.copy && !edited(snap.copy) && (snap.merged || item.keep.includes("branch")),
    "Older checkouts must be clean. Keep an unmerged branch.",
  );
  check(proof.version === fingerprint(snap) && proof.merged === snap.merged, "Registered checkout or branch changed.");
  if (proof.handoff) {
    check(proof.handoff.both || item.keep.includes("branch"), "No release for this scope.");
    check(proof.handoff.at >= Math.max(snap.since, snap.copy.latest), "Handoff predates the latest change.");
  }
}

export function eligible(item: Copy, snap: Snapshot) {
  const { checkout } = item.target;
  recorded(item, snap);
  check(
    !item.receipt && !item.retired && !item.keep.includes("checkout"),
    "Already released or checkout explicitly retained.",
  );
  check(checkout || !item.keep.includes("branch"), "Branch explicitly retained.");
  if (item.legacy) original(item, snap);
  else if (snap.tip === item.base && !edited(snap.copy))
    check(
      snap.merged &&
        (item.keep.includes("branch") ||
          (item.creator === item.owner &&
            !item.transfers.some((entry) => entry.accepted) &&
            !snap.copy?.generated.length &&
            [...snap.logbook, ...snap.extra].every((id) => id === item.base))),
      "No evidence of finished work or an unchanged session-only copy.",
    );
  if (checkout && snap.admin) unused(checkout, snap.admin);
}

function exclusive(item: Copy, snap: Snapshot) {
  const { repo, branch, checkout } = item.target;
  const common = `${repo}/.git`;
  quiet(common, true);
  check(text(`${common}/HEAD`) === `ref: ${ref(snap.main)}\n`, "Primary checkout switched.");
  if (exists(`${common}/worktrees`)) {
    for (const name of readdirSync(`${common}/worktrees`)) {
      const dir = `${common}/worktrees/${name}`;
      if (dir !== snap.admin) {
        check(text(`${dir}/HEAD`) !== `ref: ${ref(branch)}\n`, "Branch newly in use.");
        check(!checkout || text(`${dir}/gitdir`).trimEnd() !== `${checkout}/.git`, "Checkout newly registered.");
      }
    }
  }
}

function move(item: Copy, snap: Snapshot, dir: string, recheck: () => void) {
  const { checkout } = item.target;
  const { admin, copy } = snap;
  if (!checkout) return;
  check(admin && copy, "Missing checkout image.");
  const verify = (root: string, gitdir: string) => {
    quiet(gitdir);
    check(
      hash(readFileSync(`${gitdir}/index`)) === copy.index && unchanged(root, copy),
      "Files changed during quarantine.",
    );
    check(seal(root, gitdir) === snap.registration, "Worktree registration changed during quarantine.");
  };
  const held = `${dir}/original`;
  const info = `${dir}/admin`;
  const tree = stamp(checkout);
  const gitdir = stamp(admin);
  verify(checkout, admin);
  check(!exists(held) && !exists(info), "Archive already holds a checkout.");
  renameSync(checkout, held);
  check(stamp(held) === tree && stamp(admin) === gitdir, "Moved checkout changed.");
  renameSync(admin, info);
  check(stamp(info) === gitdir, "Administration directory changed.");
  verify(held, info);
  unused(held, info);
  check(!exists(checkout) && !exists(admin), "New work at the original path.");
  sync(path.dirname(checkout));
  sync(path.dirname(admin));
  sync(dir);
  recheck();
}

function receipt(dir: string, image: Image, item: Copy, save: Save) {
  const { id, target } = item;
  const { release } = image.item;
  check(release && release.snapshot === version(image.item, image.snapshot), "Archive intent changed.");
  if (target.checkout && exists(`${dir}/original/.git`)) renameSync(`${dir}/original/.git`, `${dir}/gitfile`);
  const record = {
    id,
    target,
    snapshot: release.snapshot,
    keptBranch: item.keep.includes("branch"),
    at: Date.now(),
    why: release.line,
  };
  const file = `${dir}/receipt.json`;
  if (!exists(file)) atomic(dir, "receipt.json", JSON.stringify(record));
  const result: typeof record = JSON.parse(text(file));
  check(result.id === id && result.snapshot === record.snapshot, "Different removal receipt.");
  item.receipt = id;
  save(item);
  return result;
}

function putBack(from: string, to: string) {
  execFileSync("/usr/bin/mv", ["--no-copy", "--update=none-fail", "-T", "--", from, to], { stdio: "ignore" });
  sync(path.dirname(to));
}

function interrupted(id: string, error: unknown) {
  return new Error(
    `Archive ${id}: ${error instanceof Error ? error.message : "Interrupted removal."} Check both paths and run reconcile ${id}; restore ${id} to a fresh directory if blocked.`,
  );
}

function positions(dir: string, image: Image) {
  const { checkout } = image.item.target;
  const { admin } = image.snapshot;
  const held = `${dir}/original`,
    info = `${dir}/admin`;
  const moved = exists(held),
    registered = exists(info);
  if (checkout && admin) {
    check(
      stamp(moved ? held : checkout) === image.checkout && stamp(registered ? info : admin) === image.admin,
      "Checkout or registration replaced.",
    );
    check(
      (!moved || !exists(checkout)) && (!registered || !exists(admin)),
      "A new file or directory occupies the old path.",
    );
  }
  return { moved, registered, held, info };
}

async function rollback(dir: string, image: Image) {
  const { repo, branch, checkout } = image.item.target;
  const { admin, tip } = image.snapshot;
  if (!checkout || !admin) return;
  const { moved, registered, held, info } = positions(dir, image);
  if (!moved && !registered) return;
  check(moved, "Registration moved without checkout.");
  await checkOriginal(image);
  quiet(`${repo}/.git`);
  const input = `start\nverify ${ref(branch)} ${tip}\nprepare\n`;
  await raw(repo, ["update-ref", "--no-deref", "--stdin"], input, () => {
    exclusive(image.item, image.snapshot);
    stamp(path.dirname(admin));
    stamp(path.dirname(checkout));
    positions(dir, image);
    const gitdir = registered ? info : admin;
    quiet(gitdir);
    check(branchLog(image.item.target).hash === image.snapshot.history, "Branch history changed.");
    check(seal(held, gitdir) === image.snapshot.registration, "Worktree registration changed.");
    if (registered) putBack(info, admin);
    putBack(held, checkout);
    sync(dir);
  });
}

export async function reconcile(file: string, item: Copy, save: Save) {
  const { id, target } = item;
  const dir = path.join(vault(file), id);
  if (!exists(dir)) return;
  try {
    if (!exists(`${dir}/verified`)) return await discard(file, item);
    const image = saved(dir);
    const { repo, branch, checkout } = target;
    const { tip } = image.snapshot;
    check(digest(item) === digest(image.item), "Record differs from archive intent.");
    paths(target);
    check(image.project === digest([repo, stamp(`${repo}/.git`)]), "Project changed.");
    const keep = item.keep.includes("branch");
    const current = await git(repo, "for-each-ref", "--format=%(refname) %(objectname) %(symref)", ref(branch));
    const gone = !current.split("\n").some((line) => line.startsWith(`${ref(branch)} `));
    if (!gone) check(current.split("\n").includes(`${ref(branch)} ${tip} `), "Branch has new work.");
    if ((gone && !keep) || exists(`${dir}/receipt.json`) || exists(`${dir}/gitfile`)) {
      const { moved, registered } = positions(dir, image);
      check(gone !== keep && (!checkout || (moved && registered)), "Uncertain ref result.");
      return receipt(dir, image, item, save);
    }
    check(!gone, "Missing retained branch.");
    await rollback(dir, image);
    await discard(file, item);
  } catch (error) {
    throw interrupted(id, error);
  }
}

export function available(file: string, item: Copy, afterClose = false) {
  const users = occupants(item, roster(file), afterClose);
  check(!users.length, "Another open or parked session used this checkout. Coordinate before cleanup.");
}

function released(file: string, item: Copy, offer?: string) {
  const record = item.release!;
  const before = opened(file, (db) =>
    db
      .query(`SELECT 1 FROM session_message m,json_each(${content("m")}) p
      WHERE m.session_id=?1 AND m.id=?2 AND m.type='assistant'
        AND p.value ->> '$.type'='tool' AND p.value ->> '$.name'='cleanup'
        AND p.value ->> '$.state.status'='completed' AND p.value ->> '$.state.input.action'='release'
        AND p.value ->> '$.state.input.id'=?3 AND p.value ->> '$.state.input.snapshot'=?4
        AND p.value ->> '$.state.input.reason' IS ?5 AND p.value ->> '$.state.input.decision' IS ?6
        AND p.value ->> '$.state.input.to' IS ?7 AND p.value ->> '$.state.input.branch' IS ?8
        AND (?9 IS NULL OR m.seq < (SELECT seq FROM session_message WHERE session_id=?1 AND id=?9))`)
      .get(
        item.owner,
        record.message,
        item.id,
        record.snapshot,
        record.reason ?? null,
        record.decision ?? null,
        record.to ?? null,
        releaseBranch(item) ?? null,
        offer ?? null,
      ),
  );
  check(
    before,
    offer ? "Need the owner's exact release before the Finished offer." : "Need the owner's exact deferred release.",
  );
}

export function approved(call: Call, item: Copy, snap: Snapshot, proof: Awaited<ReturnType<Call["selected"]>>) {
  const record = item.release;
  check(record, "Release this copy first.");
  if (snap.merged) check(record.to === call.owner && !record.decision && !record.reason, "Missing deferred release.");
  else
    check(
      !record.to && record.decision && record.reason && proof && proof.summary.split("\n").includes(record.line),
      "Need a verified Cleanup tap on this exact preview.",
    );
  released(call.file, item, proof?.messageID);
  if (record.reason && record.decision)
    evidence(call.file, item, snap, { decision: record.decision, reason: record.reason, message: record.message });
}

export type Removal = {
  file: string;
  item: Copy;
  snap: Snapshot;
  selected?: Call["selected"];
  proof: (snap: Snapshot, consent: Awaited<ReturnType<Call["selected"]>>) => void;
  turn: () => void;
  save: Save;
  afterClose?: boolean;
};

export async function remove({ file, item, snap, selected, proof, turn, save, afterClose = false }: Removal) {
  const { target, release } = item;
  const { repo, branch, checkout } = target;
  check(release && release.snapshot === version(item, snap), "Changed release. Inspect again.");
  const guard = () => {
    available(file, item, afterClose);
    exclusive(item, snap);
    check(hash(readFileSync(`${repo}/.git/config`)) === snap.config, "Repository configuration changed.");
    turn();
  };
  eligible(item, snap);
  guard();
  proof(snap, await selected?.());
  save(item);
  const { id } = item;
  const keep = item.keep.includes("branch");
  let moving = false;
  try {
    const { dir } = await archive(file, item, snap);
    const image = saved(dir);
    check(digest(image.item) === digest(item) && digest(image.snapshot) === digest(snap), "Archive changed.");
    snap = await snapshot(target);
    check(version(item, snap) === release.snapshot, "Files or refs changed after archiving.");
    const input = `start\nverify ${ref(snap.main)} ${snap.retained}\n${keep ? "verify" : "delete"} ${ref(branch)} ${snap.tip}\nprepare\n`;
    turn();
    const consent = await selected?.();
    const result = await raw(repo, ["update-ref", "--no-deref", "--stdin"], input, () => {
      eligible(item, snap);
      pinned(item.target, snap);
      guard();
      proof(snap, consent);
      moving = true;
      move(item, snap, dir, guard);
    });
    check(result.toString().endsWith("commit: ok\n"), `Check interrupted archive ${id}.`);
    const remaining = entries(await git(repo, "worktree", "list", "--porcelain", "-z"));
    check(
      !checkout || (!exists(checkout) && !remaining.includes(`worktree ${checkout}`)),
      `Check checkout after archive ${id}.`,
    );
    const refs = entries(await git(repo, "for-each-ref", "--format=%(refname)%00", ref(branch)));
    check(refs.includes(ref(branch)) === keep, `Check branch after archive ${id}.`);
    return receipt(dir, image, item, save);
  } catch (error) {
    if (moving) {
      const completed = await reconcile(file, item, save);
      if (completed) return completed;
    } else await discard(file, item);
    throw error;
  }
}
