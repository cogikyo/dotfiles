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

1. Read the repository's placement and setup rules before choosing a destination.
2. Confirm the existing branch, or the new branch name and explicit starting ref; do not assume the current HEAD is the intended base.
3. Check that the branch is not already attached and the destination is unused, and verify the parent directory before creating any missing directories.
4. Run only the approved creation form below, then verify the result in the new checkout.

Run these commands with the shell tool's working directory set to the resolved repository.
The examples use an absolute `$path`, a local `$branch`, and an explicit approved `$base` OID for a new branch.

Attach an existing local branch:

```bash
git worktree add -- "$path" "$branch"
```

Create a new branch from the approved base:

```bash
git worktree add -b "$branch" -- "$path" "$base"
```

For an automatic Done receipt, run `git worktree add -b <branch> -- <absolute-path> <full-base-OID>` alone from the main checkout.
Use literal shell-safe values for the approved branch, path under `.worktrees/` and full base OID.
Run checks separately. If a value needs quoting, keep the quotes and use normal cleanup instead.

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

Remove only a worktree whose work started and whose task finished; a fresh worktree passes the check below trivially.
Never remove one another open session is working in or whose task has not finished.
Fetch the remote first when the repository has one.
Run `./landed.sh <worktree> [target-ref]` from this skill directory; the target defaults to the main checkout's branch, and the check also passes when that branch's upstream contains the work.
Exit 0 prints `landed: …` when all committed and uncommitted changes match the target or that upstream; ignored files do not count.
On exit 0, remove without asking: use `git worktree remove --force -- <path>` when dirty and `git worktree remove -- <path>` otherwise, then delete its branch under Named branch lifecycle.
On exit 1, keep the worktree and report each `unique: <path>`; removal needs the user's yes for that named path.
On exit 2, keep it and report the printed refusal.
Before removing a worktree the current session lives in, move the session to the main checkout with `tools.opencode.session.move` inside `execute`.
Use Git's worktree operations rather than deleting a live worktree directory by hand.

## Named branch lifecycle

Create a branch only with its approved name and starting OID, using `git branch -- <name> <base-OID>`; this does not switch the current checkout.
For deletion, verify the named branch's tip and confirm it is not attached to any worktree or owned by another task.
After `landed.sh` passes and the worktree is removed, delete its branch without asking with `git branch -d -- <name>`; use `git branch -D -- <name>` if `git branch -d` refuses.
For other branch deletion, require approval and prove the tip is reachable from the approved retained ref; use `git branch -d -- <name>` and stop if Git refuses.
Do not rename branches, switch existing checkouts, or prune or repair worktree metadata under this workflow.
After each mutation, inspect branch refs, worktree list, and status and report what changed and what remains preserved.
