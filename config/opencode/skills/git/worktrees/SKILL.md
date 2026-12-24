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

## Verify landing and remove

Apply landing checks only to still-present linked worktrees used for this task's changes (including drafts, release, and handed-off checkouts).
Skip them for main-only work, read-only inspections, or when zero linked worktrees remain.
For any checkout already verified and removed during integration, confirm its path is absent from `git worktree list --porcelain` and its branch is deleted unless explicitly retained.

Fetch the remote first when the repository has one.

- For one still-present linked worktree, run `./landed.sh <worktree> [target-ref]` from this skill directory.
- For one or more named linked worktrees (such as drafts plus a release checkout), run `./check-landed.sh [--target <ref>] [--] <worktree>...` from this skill directory.
  - `check-landed.sh` reuses `landed.sh` on each named path without sweeping the repository and refuses an empty list or missing paths (exit `2`) so typos cannot pass silently.
  - It prints `status: landed`, `unlanded`, or `refused` with every `unique:` path and refusal, then exits `0` only when all match, `1` when any is unlanded, and `2` when any is refused or fails unexpectedly.
- When `[target-ref]` or `--target` is omitted, `landed.sh` defaults to the main checkout's branch and also passes when that branch's upstream contains the work, or `origin/<branch>` if it has no upstream.
- Ignored files do not count toward unlanded diffs.

Never treat exit `0` or `status: landed` alone as permission to remove a worktree; a fresh, active, handed-off, or unrelated checkout can also pass trivially.

- Remove a linked worktree without asking only when all of these hold:
  - Work genuinely started in that checkout.
  - This session landed that finished task's work (it need not have created the checkout), matching `commit` Finish.
  - No active owner or open session uses it, it is not an unrelated checkout, and nothing changed in it since verification.
  - The landing check reported `landed` (`landed.sh` exit `0`) against the current target or its upstream.
- Account explicitly for handed-off checkouts; if ownership is unresolved, keep the checkout and coordinate instead of removing it or leaving it silently.
- Never sweep unrelated worktrees, and keep explicit local-only checkouts intact and reported.
- Before removing a worktree the current session lives in, move the session to the main checkout with `tools.opencode.session.move` inside `execute`.
- Use `git worktree remove --force -- <path>` when dirty and `git worktree remove -- <path>` otherwise, then delete its branch under **Named branch lifecycle**.
- Use Git's worktree operations rather than deleting a live worktree directory by hand.

For any checkout with `status: unlanded` (exit `1`), keep it and inspect each `unique: <path>` against what landed.
Do not merge leftover paths blindly into the release, discard them without approval, or leave stale drafts behind silently.

- If the unique delta belongs to this task and still needs to ship, carry it through delivery before finishing.
- If it is a superseded draft or rejected experiment from this task, ask the user via `questions` (`approval: true`, `wait: true`) to keep or discard that named worktree and branch, citing the checkout, branch, and unique paths; apply any approved discard only under existing discard and branch-reachability rules.
- If it belongs to separate pending or unreleased work, keep it intact without stalling this task, name the owning feature or session (or ask whether to hand it off or discard it), and do not merge it into this release.

For any checkout with `status: refused` (exit `2`), keep it, report the printed landing-check refusal, and resolve the condition or ask the user before removing anything.

## Named branch lifecycle

Create a branch only with its approved name and starting OID, using `git branch -- <name> <base-OID>`; this does not switch the current checkout.
For deletion, verify the named branch's tip and confirm it is not attached to any worktree or owned by another task.
After `landed.sh` passes and an authorized worktree removal completes above, delete its branch without asking with `git branch -d -- <name>`; use `git branch -D -- <name>` if `git branch -d` refuses.
For other branch deletion, require approval and prove the tip is reachable from the approved retained ref; use `git branch -d -- <name>` and stop if Git refuses.
Do not rename branches, switch existing checkouts, or prune or repair worktree metadata under this workflow.
After each mutation, inspect branch refs, worktree list, and status and report what changed and what remains preserved.
