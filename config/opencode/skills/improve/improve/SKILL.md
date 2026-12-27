---
name: improve
description: Use when the user invokes /improve or asks for an improvement sweep over recent OpenCode sessions.
---

# Improve

Apply `mechanize` in Solve before proposing enforcement for a recurring correction.

## Authority

Collab owns triage, synthesis, user questions, and any approved changes.
Run papercuts and epistemology triage in-session; do not dispatch either procedure.
Find uses bounded past-mode retros in `scout/session` leaves; Solve uses the crowd scout.

## Find

### Scope

Treat `$ARGUMENTS` as extra instructions that override window, project, focus, or session count defaults, or request “find only” to skip Solve and Apply.
Accept ordinary time bounds such as “last week” or “since monday”; resolve them to explicit dates before querying.
Default to the last 3 days by `time_updated`.
Resolve the default project with `git rev-parse --show-toplevel` (read-only), or use the current directory outside a repository.
Select sessions whose `session_v2.directory` equals that path or is under it.
When the project is the dotfiles checkout (`$DOTFILES`, or `~/dotfiles` when unset), default to all projects because dotfiles owns the global config.
Select top-level sessions only (`parent_id IS NULL`) and exclude the current session using `$OPENCODE_SESSION_ID`.

### Store

Use `list` for exact-directory selection; prefix selection needs `sql` because `list.directory` is exact.
For prefix selection, match the project path itself or paths beginning with that path plus `/`.
Report the sampled top-level count and oldest-to-newest `time_updated` span once, disclosing any truncation without claiming full coverage.
Read through `tools.opencode.sessions` inside `execute`; report its store-wide `hidden` count as a coverage gap, not a count for the selected window or project.
Do not try to reach `REFUSALS`-hidden sessions another way.

Include state-tagged roots with `ISSUES` or `REVIEWME`, including those closed before the Done tool.
Before triage, read `session_v2.metadata.issueResolutions` via `sql` for sampled roots.
Count only entries whose `root` equals that session's ID. Forks can inherit another root's history.
Skip resolved issues, not whole sessions: keep new failures and unrelated friction.
Use the Done summary when available; older sessions may have only a flag and transcript.

### Triage

Load `papercuts` and `epistemology` and use their relevant methods with this skill's scope defaults.
Classify failed shell calls and subagent errors over the window with papercuts, carrying its diagnoses forward.
Scan user-role text for corrections and preferences with epistemology's candidate-reading method.
Watch Collab reply shape as an open question: which replies needed `##` sections or a TL;DR, and which short ones were enough, judged by the user's re-asks, "adhd", or "too much".
In `~/.local/share/cogikyo/lab/write-ups/` on costello, skip `work/` and select cards whose `session.root` is in the sample.
Search their `card.json` and `words.md` by subject. Read each relevant `answer` in full, both `choices` and `text`.
Compare weaker pages with the ones he praised and name what they lack.
Never copy page or reply text into public files, including dotfiles.
Do not write a full epistemology report; triage selects sessions and preserves their evidence and diagnosis.
Pick the sessions with the densest useful signal within the leaf budget in Fan out, unless the user's instructions change it.
When evidence is spread thin across many sessions, such as one small correction in each, send it straight to synthesis.

### Fan out

Prioritize unresolved `ISSUES` and `REVIEWME`.
Give leaves the exclusions before past-mode retro. Do not rescan resolved findings.
Run background `scout/session` leaves in parallel, at most 8 per sweep.
Count each selected session's compactions with `sql` over its `session_message` rows of type `compaction`.
Give a session with fewer than 4 compactions one leaf.
Split a session with 4 or more into leaves of about 3 compaction segments each, bounded by message `seq`; every leaf counts toward the budget.
These thresholds are first guesses; revise them from real sweeps.
Tell each leaf to load `retro` in past mode for its session and children, supplying the ID, focus, triage evidence, and papercuts diagnosis.
Give a split leaf its `seq` range and tell it to read only that range and the children created during it.
At the opening boundary, read any nonempty compaction summary and any historical `metadata.digest` on the compaction row.
When neither carries task state, report missing pre-range context as an evidence gap.
Merge a split session's leaf findings before cross-session synthesis.
Require read-only findings marked unconfirmed, each with a question the user would need to answer.
Synthesize after the leaves return; report failed or incomplete leaves as evidence gaps.

### Synthesize

Deduplicate the triage and leaf findings, preserving distinct evidence and open questions.
Promote findings that recur across independent sessions using epistemology's evidence bar.
Count explicit feedback already given, even in one session, as confirmation only of what the user stated.
It neither confirms inferred causes or broader rules nor authorizes edits.
Ask only unresolved questions, one or two at a time.
Discard single-session findings unless the user has confirmed the reusable lesson.
State problems and their evidence without proposing fixes.
After tagging, take confirmed problems straight into Solve unless the user asked only for findings.

### Tag

Before Apply, `/improve` authorizes only additive tags on idle, state-tagged samples.
Never change active or open sessions, including flags-only samples of any age.
Read **Tags** in `../../orchestration/done/SKILL.md` and add only flags the evidence supports.
Reserve `issues` for unresolved process findings.
Call `tools.opencode.session_tag` through `execute` with only `sessionID` and `add` (lowercase flag names).
Report every tag written.

## Solve

Load `crowd` for the confirmed problems, then combine local fixes with any crowd ideas into ranked proposals.
Use epistemology's smallest-owner list, plus `opencode.json` permissions and plugins or tools.
Keep papercuts' permission protections and omit secrets from evidence.
Name the concrete changes and targets in each ranked proposal.
Unless the run is report-only, propose a workflow for the fixes you recommend.
Ask first only if you need his decision to know which plan to offer.

## Apply

Apply only proposals the user specifically approves.
Global-config edits land in the dotfiles checkout; say when that is a separate repository from the current project before approval.
Keep edits inside approved targets and inspect the resulting changes.

### Resolve verified fixes

Approval to apply a fix includes recording it only after verification on the affected behavior.
For each affected idle, state-tagged `ISSUES` root, recheck its history and outstanding findings.
Unless the tool is already visible, run `search('session_resolve')` in Code Mode first.
Call `tools.opencode.session_resolve` through `execute` once per verified issue:

- `sessionID`: the affected root, never the current session or a child.
- `issue`: a stable, single-line name (up to 120 characters).
- `evidence`: what changed and the passing check (one line, up to 240 characters).
  Omit secrets and transcripts.
- `remaining`: use `true` for other candidates or incomplete coverage.
  Only `false` on the last verified fix removes `ISSUES`.

The final entry's optional `clearSeq` is the expected session event sequence after saving evidence, not proof that `ISSUES` cleared.
Retry an interrupted final write with identical input only if the root is still idle and eligible.
The tool can finish the title change only while that entry is last and the sequence still matches.
Leave newer activity visible. Report recorded fixes, remaining flags and gaps.
Never bulk-clear `ISSUES` or record proposals as fixes.

## Report

Return confirmed problems and their evidence for find-only runs, or ranked proposals otherwise.
Report as epistemology does, plus:

- Scope and any coverage gaps.
- Any crowd source URL and date used.

Distinguish proposals from approved changes actually applied.
