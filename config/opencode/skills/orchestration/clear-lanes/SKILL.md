---
name: clear-lanes
description: Use when the user invokes /clear-lanes or asks to close stale delegate lanes.
---

# Clear lanes

Collab owns this procedure and runs it without asking for each lane.
Its history stays, so a wrong close costs a re-brief.

## Read

1. Run `lanes` for the current session; read any saved-output file first, and follow any continuation `cursor` with `lanes({ cursor })` until none remains.
2. Collect each open child, including unnamed one-shots, with its status, agent, last activity, and session ID.
3. Recall from this conversation which lanes still own open work.

Skip successfully completed one-shots and any linked rows already `closed`; keep running children open, but report suspected stalls.
The default `lanes` listing omits closed unlinked children and reports their count; pass `sessionID` for one tracked child or `all: true` for paged history when needed.

## Judge

Close a lane when any of these holds:

- Its work was accepted, committed, or abandoned, and no remaining work or pending decision depends on it.
- A newer lane took over its scope, such as a re-brief under a new name.
- It exists only for a finished demo, probe, or smoke check.

Keep a lane when it has an open repair round, awaits user feedback, or a planned next step names it.
When the evidence is mixed, keep the lane and list it as a candidate.
User arguments override this judgment: close exactly the lanes they name, or keep the ones they protect.

## Close

Call `lanes_close` once with a `lanes` array of every lane name or session ID to close.
Report skipped lanes with the reason the tool returned.
Pass an unnamed one-shot by its session ID.

## Report

Lead with the counts: closed, kept, and skipped.
List closed lanes with one short reason each, then kept lanes with the work that keeps them open.
Also list interrupted or stalled one-shots by agent and session ID so the user can judge lost work; do not claim nothing is running while one is still running.
