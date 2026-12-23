---
name: commit
description: Use for any commit, including "commit all" or "commit this", and for finishing an active merge.
---

# Commit

**Approved scope** means this session's reviewed changes or the exact scope the user named; it needs no user yes.

## Preflight

Before any Git mutation:

1. Verify the repository root, current branch, selected worktree, and worktree list.
2. Run `git status --short --untracked-files=all`, `git diff --stat`, and `git diff --cached --stat`.
3. Check `MERGE_HEAD` and `git diff --name-only --diff-filter=U` for an active merge.
4. Read each approved untracked file before staging it.
5. Check `git log --oneline -10` for recent message style.

Read hunks only for conflicts, mixed files, and files this session hasn't read or reviewed or that may hold someone else's work.
A stat alone never proves what those contain.

Identify the exact approved paths and their semantic story or story sequence.
Treat pre-existing staged content as separately owned unless the approved scope includes it or an active merge owns it.
Do not silently combine that content with an ordinary commit.
Stop when scope, repository, branch, worktree, or ownership is ambiguous.

An ordinary commit edits no content; only an active merge's conflicted files may change.

## Select stories

Commit one atomic story at a time, and repeat across stories unless the user limits the work to one commit.
Do not ask the user how to split when the diff makes it clear.
A clean worktree is not the goal; leave unrelated or later work dirty.
With several approved stories, commit them all, then report any unapproved or blocked remainder.

### Find each story

One commit tells one semantic story.
Approved paths bound the search; they do not prove that all changes belong together.

Strong split signals include:

- The subject naturally needs `and`.
- Body bullets describe concerns without one shared intent.
- The scope contains distinct features, fixes, or maintenance work.

When the user limits the work to one commit and more than one story is present, propose a split and stop; otherwise use the split as the commit sequence.
Keep one coherent cross-file behavior together even when it touches many files.

### Stage one story

1. Stage a whole file only when every changed hunk belongs to the story.
2. For mixed files, apply a reviewed patch with `git apply --cached`; attended Collab may also use `git add -p` when explicitly authorized.
3. Review all coverage this session added to the staged diff, including expansions in existing files.
   - Verify the evidence for each addition under `COLLAB.md` Checks and keep only the minimum.
   - Exclude unsupported additions from the commit without deleting unrelated work.
4. Confirm from `git diff --cached --stat`, plus the staged hunks of any split file, that the index contains exactly one complete story.
5. Commit the reviewed index without pathspecs so partial staging remains authoritative.

An index patch comes from the inspected worktree diff and contains only the selected story.
Applying it with `git apply --cached` changes the index without changing the worktree.

- Permission denies `git add .`, `git add -A`, `git add --all`, `git add -u`, and `git commit -a`; also avoid broad directory pathspecs.
- Do not use backup files, custom index machinery, stash, reset, or worktree edits to isolate a story.
- Unstage only with explicit path-scoped `git restore --staged` operations.
- Do not discard worktree content.

Stop when mixed hunks or pre-existing staged state cannot be isolated with index-only operations.
After a partial commit, and after every commit in a multi-story workflow, check status and both stats for what remains.

## Write the message

Use `verb(scope/context): short summary`.

### Subject

- Write an imperative, specific summary that explains the story without the diff.
- Derive the scope from the owned path and concern inside the repository, never the repository's own name, even when recent history uses it.
- Prefer a concrete two-level scope over a broad top-level label.
- Use `!` only for a real breaking change.
- Avoid vague `update`.
- Use `improve` or `adjust` only when a more precise verb does not fit.

| Verb       | Use                                                           |
| ---------- | ------------------------------------------------------------- |
| `feat`     | Major new functionality or an entirely new feature.           |
| `add`      | A new file, option, component, or small addition.             |
| `remove`   | The goal is to delete a feature, option, or obsolete code.    |
| `extend`   | An existing feature gains a capability.                       |
| `improve`  | A general quality improvement lacks a more precise verb.      |
| `adjust`   | A small behavior, permission, ordering, or threshold changes. |
| `edit`     | Static content or values change.                              |
| `fix`      | A defect is corrected.                                        |
| `ui`       | Visual presentation, layout, styling, or components change.   |
| `ux`       | User flow, interaction, copy, affordance, or feel changes.    |
| `dx`       | Developer workflow, tooling, ergonomics, or clarity changes.  |
| `simplify` | Code becomes less complex; behavior stays the same.           |
| `reorg`    | Code or file organization changes; behavior stays the same.   |
| `style`    | Formatting or whitespace changes only.                        |
| `docs`     | Human-facing documentation changes.                           |
| `test`     | Tests or test artifacts change.                               |
| `chore`    | Build, dependency, or configuration maintenance changes.      |
| `ci`       | CI or deployment automation changes.                          |

### Shape

These rules are absolute.
The tool guard rejects a `git commit` that breaks them, before the commit runs.

- The subject is one line of at most 72 characters.
- A blank line separates the subject from the body.
- The body is one bullet list with no blank lines and no prose paragraphs.
- Every body line is a bullet: `- ` for a point, or two spaces then `- ` for detail under the bullet above it.
- Every line is at most 72 characters, including its indent.
- A bullet never wraps onto a second line.
  - When a point needs more words, cut it to one line.
  - Move supporting detail into nested bullets with two spaces then `- ` under it.
  - Split the commit when the points do not share one story.

### Body

- A tiny atomic commit may use only the subject.
- The body is **1–3 main bullets**, with nested detail only when it helps.
- Use **short phrases**, not long sentences or word dumps.
- More points usually mean the work should be separate commits; a large intentional commit is the exception.
- The message must read **at a glance in a lazygit preview**.
- Bullets state facts about the change.
  - Keep questions, guesses, and investigation notes out of the message.
- Do not inventory files or mechanically repeat the subject.

Write the subject and body as one message.
Pass it through `-F -` rather than several `-m` arguments, because each `-m` creates a separate paragraph.

```bash
git commit -F - <<'EOF'
fix(complete/trust): skip the trust row for an empty TrustedForm cert

- check the cert length before copying the session pointer
  - the struct literal stored an empty cert as ""
- keep isJornaya partners from seeing an untrusted row as trusted
EOF
```

For automatic Done receipts, run each `git commit -F - <<'EOF'` block alone with the shell tool's `workdir` set to the linked checkout's absolute path.
Run checks separately instead of chaining commands.

A merge commit may keep its generated subject when it already names both parents.

## Create each commit

Create each reviewed commit without asking once its checks pass and Collab has run any required `build/scribe` pass for comments or docs.
Brief a comment pass as a cut: name the hunks and ask for the fewest comments that stop a reader's wrong belief.
Leave out lists of kinds of facts to keep, such as contracts, signs, or units, because scribe reads them as a checklist.
Run hooks normally.
Only stage and return a command when the user explicitly requests manual execution.
If an explicit instruction says to skip hooks, return a command with `--no-verify` and do not run it.

Permission denies `--no-verify` and `--allow-empty`; also leave hooks and Git configuration as they are.

### Hook failures

A hook failure does not expand edit authority.

1. Preserve the hook output and inspect status plus both diffs again.
2. Confirm that Git did not create the commit before retrying.
3. Correct message or index-only failures directly, then retry the uncreated commit.
4. Fix a content failure directly only when the active task already authorizes the edit, the fix stays in approved paths, and no semantic decision is required.
5. Run the smallest relevant check, stage the exact repaired hunks, and retry.

Treat hook-created worktree changes as real changes and inspect them before staging.
Do not amend the failed attempt; retry an uncreated commit or report an unexpected existing commit before continuing.

For substantive, unrelated, or ambiguous failures, stop and report the failing hook, affected paths, and smallest likely repair.
Suggest a repair workflow with an owner and falsifying check when the correction exceeds the active task.
Resume committing only after that repair settles.

## Active merge

This skill may finish an active merge only when the user directs it, and it does not start any integration operation.
If a rebase is active, stop this workflow without aborting it and return for a separately approved `rebase` action.

1. Inspect each conflict from the merge base, ours, and theirs.
2. Resolve from those versions plus the approved intent without choosing a whole side blindly.
3. Edit only conflicted files and their conflicting concerns.
4. Stage only explicit resolved paths.
5. Inspect `git diff --cached -- <path>` for each resolved path, and the remaining unmerged paths.
6. Complete the merge with one merge commit.
7. Keep the existing merge message unless the user supplies a replacement.

Abort only when explicitly requested and doing so preserves all pre-existing work.
If safe continuation or abort is uncertain, stop and report the exact OIDs and conflicted paths.

## Boundaries

- Amend or create fixup and squash commits only when the user asks or approves.
- Do not push, stash, checkout, switch, reset history, clean, or mutate worktrees.
- Do not alter branches, refs, remotes, Git configuration, or unrelated repository content.
- Do not start a merge, rebase, cherry-pick, or other integration operation.
- Do not commit during a rebase or cherry-pick.
- Do not chain into another Git procedure.

Completing an already-started merge is the only integration exception.
Removing this session's landed worktree and branch under Finish is the only worktree, branch, and chaining exception.

## Finish

Check the final status.

- After a commit, compare `git show --stat` with the approved paths and record its OID with `git rev-parse`.
- After a handoff, report the staged paths, exact command, and that no OID exists yet.

When the commit, a merge, or a fast-forward puts a worktree's branch on the main branch, remove that worktree and delete its branch under `worktrees` without asking.
Scope this to the worktree whose work this session landed; never sweep other worktrees.

Summarize the message, affected paths, hooks or checks, preserved dirty state, and residual risk.
Report the landed commit list with the story and files per commit.
Include merge resolutions when applicable.
