---
name: worktrees
description: Use for any branch or worktree creation, switch, or removal, and for resolving `path@branch` targets.
---

# Worktrees

Resolve checkouts, then create, verify, or remove branches and worktrees through named safe operations.
Do not repurpose another work thread's checkout.

## Preflight

Interpret `<repository-or-worktree-path>@<branch>` as a repository target by default.
Split at the final `@`, resolve the filesystem prefix, then check the suffix as a branch or ref in that repository.
Treat the complete string as a literal path only when the user marks it literal or repository evidence rejects the split.
For example, `~/dotfiles@main` means path `~/dotfiles` and ref `main`; a suffix that is not a Git ref stays part of the path.

Worktrees normally live under `<repository>/.worktrees/<name>`.
Use `git worktree list --porcelain` as authority for their paths and branches; directory names are only hints.
A workspace root may contain several repositories without being a repository itself.
Resolve each repository independently rather than carrying one sibling's branch choice into another.

For each target:

1. Verify the repository root, current branch, worktree list, and staged, unstaged, and untracked changes immediately before editing, delegating, or running branch-sensitive commands.
2. Reuse the worktree holding the requested branch, even when the user supplied the main repository path.
3. If the supplied worktree is on another branch, locate the matching worktree instead of switching that checkout.
4. If no matching worktree exists, return a creation plan for approval unless the current brief already approves that exact operation.
5. Pass children the resolved repository root, exact worktree path, and verified branch or detached ref instead of unresolved `path@branch` notation.
6. Recheck Git state after interruptions, child returns, or signs of concurrent checkout changes.

Use these read-only checks in the resolved checkout:

```bash
git rev-parse --show-toplevel
git branch --show-current
git worktree list --porcelain
git status --short --untracked-files=all
```

An empty branch name means detached HEAD; verify its commit against the requested ref before treating it as the target.

## Create an approved worktree

Prefer reusing the task's original checkout when it can ship safely.
Create a separate release checkout only when the original holds unrelated or unreleased changes that cannot ship from it.
When a task uses more than one linked checkout, track all of them so delivery accounts for them together.

1. Read the repository's placement and setup rules before choosing a destination.
2. Confirm the existing branch, or the new branch name and explicit starting ref; do not assume the current HEAD is the intended base.
3. Check that the branch is not already attached and the destination is unused, and verify the parent directory before creating any missing directories.
4. Use `cleanup` to create or attach branches in repos covered by **Local cleanup** in `COLLAB.md`.
   Guard blocks raw and native worktree creation, including `--detach` and `-d`, in covered repos.
   Use `cleanup` with a named branch for rehearsals, or `git archive` when only files are needed.

Pass the absolute main `repo`, local `branch`, full `base` commit ID and absolute `checkout` path.
Use `action: "create"` for a new branch, omitting `checkout` for a branch alone.
Use `action: "attach"` with the existing tip as `base` for an existing branch.
Both actions release the branch and checkout together by default.

For excluded repos, run the approved Git form in the main checkout:
`git worktree add -- "$path" "$branch"` to attach, `git worktree add -b "$branch" -- "$path" "$base"` to create, or `git branch -- "$branch" "$base"` for a branch alone.

A remote-tracking ref or detached checkout needs an explicit branch/tracking or detached-HEAD choice; do not rely on Git guessing the intended form.
Uncommitted changes stay in their original worktree; the new checkout starts from the selected committed ref.

## Verify readiness

Run the target checks inside the selected worktree and confirm its absolute path, branch or commit, and entry in the worktree list agree.
Identify unresolved merges or unexpected changes rather than declaring the checkout ready because creation returned success.
An existing dirty worktree may be usable when its changes are understood and do not interfere with the approved scope.

Untracked context overlays, local config files, and installed dependencies are not copied from another checkout.
Check the scoped instructions and repository-owned setup requirements before editing or delegating.
If expected context is missing, stop and establish the authorized repair; a workspace-wide relink or install is not implied by worktree creation.

Report the repository and exact worktree path, verified branch or commit, whether it was reused or created, and any setup blocker.
For creation, include the starting ref; distinguish a Git checkout that exists from one ready for the assigned work.

## Recover without losing work

- If checkout reports local changes that ordinary status did not show, inspect the named paths with `git ls-files -v` for `skip-worktree` or `assume-unchanged` flags before choosing a repair.
- On a branch attachment or destination collision, reread the worktree list and inspect the existing path instead of retrying with force.
- After an interrupted creation, reconcile the destination and Git metadata before issuing another add command.
- Do not clear index flags, stash, reset, clean, commit, or delete files to make an operation pass without approval for that action.

## Check delivery

Check only linked worktrees still present where this task made changes.
Include drafts, releases and handoffs. Fetch first when there's a remote.

From this skill directory, run `./landed.sh <worktree> [target-ref]` or `./check-landed.sh [--target <ref>] [--] <worktree>...`.
Without a target, these check the main checkout's branch and its upstream, or `origin/<branch>` if it has no upstream.
The comparison skips files excluded by Git's ignore rules.

`landed` compares content, not ownership or permission to remove.
For `unlanded`, compare every `unique:` path to what shipped.
Finish missing delivery, identify earlier decisions that explain replacements or rejections and keep separate work out of the release.
On `refused`, preserve the checkout and pass on the printed reason.

## Local branches and worktrees

Do not rename branches, switch existing checkouts, or prune or repair worktree metadata under this workflow.
Follow **Local cleanup** in `COLLAB.md` for removals, including branches without a checkout.
If you're in the worktree, move back to the main checkout first with `tools.opencode.session.move` inside `execute`.

**As a visitor**, sign off only when your whole tree has finished with the recorded checkout.
Tracked file and shell calls block cleanup while running. A completed read leaves no claim and cannot clear earlier use.
For a tracked clean merged copy, completed visits no longer block removal.
For unique work, a write or uncertain command can block removal until sign-off or closure.
After a build, write or uncertain command, move your sessions out and wait for your lanes, jobs and checkout processes to finish.
In a new message, call `cleanup` with `action: "leave"` and the absolute `checkout` path.
Only the visiting root can sign off, never a lane, owner, creator of a registered older copy or pending handoff recipient.
This ends only that root's recorded use. It removes nothing and grants no release. Later use blocks again.

**Release both the branch and checkout** after landing.
Cleanup checks the main checkout's branch first, then any local `master`, `main`, `origin/master` and `origin/main` refs.
Fetch first and check `mergedRef` and `mergedOid` in `inspect`, especially when the main checkout runs `preview`.
Cleanup accepts clean copies by ancestry or by matching every patch on a linear branch, including whitespace.
A conflict-free merge that leaves the target tree unchanged also counts if the branch changed the tree since the merge base.
Publish tries this automatically after a local dotfiles landing. Check its note and `list` for anything left.
Done refuses a closing recommendation while an owned copy lacks a release, handoff or explicit keep.

In covered repos, use `cleanup` actions by copy `id`, not direct removal commands:

- `keep` only what Cullyn asked to retain, never as a fallback for an error.
  `keep` and `unkeep` take `what`: `branch`, `checkout` or `both`. Keeping only the branch still requires releasing the checkout.
- `handoff` takes the receiving root ID in `to`. The recipient must `accept` the unchanged copy.
- `inspect` returns the `snapshot` for `release`. **Release removes merged copies immediately.**
  Omit `branch` except on a registered older release of both.
  To defer a merged copy, pass the Leftover Cleanup Maintainer's session ID in `to`.
  That Maintainer can `resolve` it as soon as it's free. `cancel` withdraws a pending handoff or deferred release.
- When replacing or rejecting a draft, say why after the last edit. Name its absolute checkout path or its branch and short commit ID on that line.
  For unique work, pass that message ID in `decision` and the full decision line in `reason`. Find it with a `sessions` text query.
  If the record is unclear or a later instruction changed it, leave the copy in place.
  Use `recommend: "cleanup"` with `preview` on its own line in `done.summary`, unchanged, without a bullet or indent.
  Only `apply` in the confirmed Cleanup turn can remove it.

Leave blocked copies in place and name the blocker.
Wait for unfinished calls, open sessions in the checkout and checkout processes to clear.
For unique work, also wait for active lanes in any tree that used it, even after sign-off, closure or handoff.
Report the result and verify the remaining branches, worktrees and status.
For recovery, see [Local cleanup](../../../plugins/README.md#local-cleanup).

**Leftover Cleanup:** An active Maintainer may `resolve` a clean merged copy by `id` after its unheld owner closes, even without a deferral.
Under those conditions, use `unkeep` only when you verify that the owner added the keep because cleanup failed.
Never override a hold Cullyn requested. If the reason is unclear, leave the keep in place.
For an unrecorded clean landing in a covered repo, `sweep` takes the absolute `repo`, local `branch` and absolute `checkout` if attached.
It archives and removes both. Never sweep a dirty, unmerged, kept, protected or occupied copy.
Wait for any visiting root, lane or job to finish.
For a zero-commit checkout, even an idle open or parked root's recorded use blocks a sweep.

### Register an older checkout

Only register an unrecorded, clean checkout that your root created or the creator's root released to you.
Stop if the creator is held, the checkout has active work or the instructions conflict.
After the creator closes, only its named recipient can register merged work.

**Wait until after any planned merge to register.**
If the merge status changes after registration, the proof no longer matches.
Leave the copy for review even if you chose to keep the branch.

**To hand off an unrecorded checkout**, the creator's root sends `info` mail to the receiving root after the last change.
Send notes or a `Look into:` line in an earlier assistant message.
If a condition still applies, wait to release the checkout.
Use the exact subject `Checkout release` and one of these lines as the **entire body**, with the absolute checkout path, full tip commit ID and local branch name:

- `I release PATH at FULLTIP, keep branch BRANCH.`
- `I release PATH at FULLTIP and branch BRANCH.`

Only the recipient can then register the copy.
To withdraw or discuss a release, mail that recipient under another subject.
Check the creator's other mail in the same assistant message and all later mail before registering or removing.
Any other mail to the recipient blocks the release unless it is another exact release for a different checkout and unrelated branch.
Mail to someone else blocks the release if its subject or body names the checkout folder or branch, even inside a path.

1. Check `registrable` with the [read-only CLI](../../../plugins/README.md#local-cleanup).
   For unmerged work, finished visits can make `eligible` false without preventing registration.
   Active calls or sessions in the checkout can block registration or removal without appearing in `visitors`.
2. Choose `what: "checkout"` to retain the branch.
   Choose `what: "both"` only for a merged branch the creator also gave up by name.
3. Call `cleanup` with `action: "register"`, `what`, absolute `repo` and `checkout`, and the local `branch`.
   Pass the assistant message ID of the successful `git worktree add -b` in `creation`.
   For a handoff, pass the assistant message ID of the creator's outgoing mail in `handoff`.
   Verify that the full line releases this checkout at its current tip after the last change.
   Registration accepts the handoff and removes nothing.
4. Ask each root in `visitors` to `leave` when finished. Check the current visits with `inspect` by `id`.
   The creator cannot sign off on later use after a handoff. Stop if it used the checkout again.
5. Pass `id` and `snapshot` to `release`. For `both`, repeat the exact `branch` even when deferring.
   **Without `to`, release removes the copy immediately.** Wait for all visits to clear first.
   A clean checkout can go without a Cleanup tap even if its retained branch is unmerged.
   To close before visits clear, defer only a merged copy to the Maintainer as above.

Use `keep` to narrow the scope or `cancel` to withdraw a deferred release.
You cannot transfer a registered copy by tool or mail.
If proof fails or work changed, stop. Never use a draft decision to replace missing ownership proof.
