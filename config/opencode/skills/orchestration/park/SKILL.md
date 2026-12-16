---
name: park
description: Use when approved work must wait for a dependency or Cullyn or SESSION PM asks to park or unpark a session.
---

# Park

A parked session is set aside on purpose, with a reason and a wake condition.
Open (`Ctrl+O`) normally lists parked sessions under Parked.
It shows desk QA under Waiting without clearing the park.

> [!IMPORTANT] Only Collab can set its own work wait.
>
> Set any other park only when Cullyn or SESSION PM asks.
> Never park to make a session look done.

## Work wait

Between assignments, an Owner assigned to this root with Drive confirmed on may await mail or PM work without parking.
Owners can set timers for scheduled work. Never infer a role from a title.

Continue independent approved work first.
For a brief handoff, rely on the running child or job's completion notice.
Use `question` for a user decision and respect holds without asking again or scheduling a wake.
If only a work dependency remains, call `tools.opencode.session_park` inside `execute` for your own session now.

- **why:** name the dependency on one short line, at most 120 Unicode code points.
- **next:** give the exact approved recheck. A wait always sets `resume: true`.
- **wake:** use `{ kind: "wait", at }` with the expected time at least one minute ahead (ISO string or epoch ms).
  - Omit `at` for a 30-minute alarm.

Relay the returned receipt with the reason, due time and next step.
The park sets a one-shot alarm. Do not poll or add a second timer.
Reassess on the matching alarm or earlier input, including a failed result.
Ignore stale alarms. A wake grants no approval to restart a job or expand scope.
If still blocked after the third consecutive alarm, ask via `question` instead of parking again.

## Requested park

Call `tools.opencode.session_park` inside `execute`; omit `sessionID` to park the caller.
Only top-level, open, non-`REFUSALS` sessions can be parked.
A requested park replaces an earlier park, but a `wait` cannot replace a requested park.
Keep explicit peer holds under the requested control, such as `blocked` or `dependency`.
Standby and self-waits give no authority to park another session or override a hold.

```js
await tools.opencode.session_park({ why, next, wake, resume });
```

- **why:** Cullyn's reason in his words, short enough for a list row.
- **next:** the exact next step when the session comes back.
- **resume:** true only when `next` is already-approved work; otherwise it comes back to Cullyn.
  - It defaults to true for `usage` and `council`, false otherwise.

Pick `wake` from the reason given when asked to park, and prefer the most specific kind that fits.
`manual` is the rarest kind: ready work Cullyn deliberately put off, with nothing to wait for.
Never invent a wake condition that was not stated.

| Kind         | Shape                              | Wakes when                          |
| ------------ | ---------------------------------- | ----------------------------------- |
| `manual`     | `{ kind: "manual" }`               | Cullyn brings it back               |
| `time`       | `{ kind: "time", at }`             | `at` (ISO string or ms) passes      |
| `soak`       | `{ kind: "soak", at }`             | `at` passes, as for `time`          |
| `usage`      | `{ kind: "usage", provider }`      | weekly windows spare, or overclock  |
| `council`    | `{ kind: "council", seats }`       | no `provider/model` seat is capped  |
| `blocked`    | `{ kind: "blocked", on }`          | `on` mails back, closes, or is gone |
| `qa`         | `{ kind: "qa", on }`               | Cullyn is on `on`: desk or phone    |
| `check`      | `{ kind: "check", command, cwd? }` | PM runs `command` and it exits 0    |
| `dependency` | `{ kind: "dependency", on }`       | evidence shows `on` is met          |
| `work`       | `{ kind: "work" }`                 | Cullyn says he's back on paid work  |
| `personal`   | `{ kind: "personal" }`             | Cullyn says he's on personal time   |
| `backburner` | `{ kind: "backburner" }`           | PM raises it for related work       |

For `blocked`, also mail the blocking session asking it to mail back when its result lands, because its mail is what clears the park.
Send that mail as `info`: any mail from the blocker clears the park, and an `ask` would draw an immediate reply.

Choose `work` or `personal` by the focus Cullyn is returning to.
Put any narrower scope, such as “back at work on LeadPier”, in `why`.
Use `dependency` for a nonblank, named prerequisite no specific kind covers, including a result needed from another project.
When the condition is Cullyn's choice, wait for his explicit signal; activity does not imply it.
Use `backburner` for low-priority ideas that sit in the pile.

Use `soak` over `time` when the wait lets data build up before a measurement.
For `usage`, `provider` is a usage provider ID; each Anthropic account has its own.
For `check`, give a read-only command, such as one that proves a running build contains a commit.

While parked, the session's system context carries a Parked line.
Handle incoming mail without resuming the parked work.

## Unpark a requested hold

- Cullyn's own message, including `/regroup`, clears only that session's park.
- Mail from the `blocked` session clears it; other mail does not.
- PM clears it with `{ clear: true }` when it wakes the session, then mails it.
  - With `resume`, the session does `next`.
  - Without it, the session raises `next` to Cullyn with a question form.

## PM

`tools.opencode.parked` lists parked sessions with `{ kind?, due? }` filters.
It returns `{ rows }`; each row carries the `park` record, whether it is `due`, and a short `because` to relay.
PM skips `wait` rows entirely; their own alarms handle them.
`check` rows are never due there; PM runs the command itself.

`manual`, `dependency`, `work`, `personal`, and `backburner` rows are never due there.
PM never wakes one on a schedule or by age.

During the reviews and focus changes PM already does, check these holds:

- **manual:** reconsider it and suggest it back to Cullyn when the put-off work now fits; do not wake it in bulk.
- **work** and **personal:** wait for Cullyn to say he's back, matching both the kind and any scope in `why`.
  - If another session relays his signal, verify what he said.
  - Never infer a return from activity, titles, desk presence, repo, schedule, or unrelated mail.
  - A return does not authorize parking sessions for the other focus.
- **dependency:** act only on confirmation of that exact condition, not on a focus change generally.
- **backburner:** check it only when active work starts or changes scope so that doing both is worthwhile; age or a shared repo is not enough.

For matching focus holds and confirmed dependencies, clear and mail only sessions with `resume: true` and an already-approved `next`.
Leave the rest parked and bring them to Cullyn without starting work.
Raise each shared hold once as a group.
Raising a hold is not approval to unpark it, and a prompt Cullyn dismissed stays dismissed.

Sessions idle more than 7 days and not parked show as Stale.
PM re-evaluates or respawns stale sessions by hand.
