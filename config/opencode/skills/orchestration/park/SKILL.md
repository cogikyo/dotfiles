---
name: park
description: Use when Cullyn or SESSION PM asks to park a session, set it aside until a condition, or unpark it.
---

# Park

A parked session is set aside on purpose, with a reason and a wake condition.
Cullyn sees it in the Open list's Parked group, and SESSION PM wakes it when the condition holds.

> [!IMPORTANT] Park only when Cullyn or SESSION PM asks.
>
> Parking is not finishing; never park to make a session look done.

A parked session leaves the Idle group, so self-parking hides unfinished work from Cullyn.

## Park

Call `tools.opencode.session_park` inside `execute`; omit `sessionID` to park the caller.
Only top-level, open, non-`REFUSALS` sessions can be parked, and a new park replaces an earlier one.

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
| `backburner` | `{ kind: "backburner" }`           | PM raises it for related work       |

For `blocked`, also mail the blocking session asking it to mail back when its result lands, because its mail is what clears the park.
Send that mail as `info`: any mail from the blocker clears the park, and an `ask` would draw an immediate reply.

Use `dependency` for a nonblank, named condition that no specific kind covers, including an explicit return to a work focus.
When the condition is Cullyn's choice, wait for his explicit signal; activity does not imply it.
Use `backburner` for low-priority ideas that sit in the pile.

Use `soak` over `time` when the wait lets data build up before a measurement.
For `usage`, `provider` is a usage provider ID; each Anthropic account has its own.
For `check`, give a read-only command, such as one that proves a running build contains a commit.

While parked, the session's system context carries a Parked line.
Handle incoming mail without resuming the parked work.

## Unpark

- Cullyn's own message into the session clears the park, including `/regroup`.
- Mail from the `blocked` session clears it; other mail does not.
- PM clears it with `{ clear: true }` when it wakes the session, then mails it.
  - With `resume`, the session does `next`.
  - Without it, the session raises `next` to Cullyn with a question form.

## PM

`tools.opencode.parked` lists parked sessions with `{ kind?, due? }` filters.
It returns `{ rows }`; each row carries the `park` record, whether it is `due`, and a short `because` to relay.
`check` rows are never due there; PM runs the command itself.

`manual`, `dependency`, and `backburner` rows are never due there; PM decides them by judgment.
PM never wakes one on a schedule or by age.

During the reviews and focus changes PM already does, check these holds:

- **manual:** reconsider it and suggest it back to Cullyn when the put-off work now fits; do not wake it in bulk.
- **dependency:** act only on confirmation of that exact condition, not on a focus change generally.
  - When `resume` is true and `next` is approved, PM may clear the park and mail the session to do `next`.
  - Otherwise PM raises it to Cullyn, and it starts no unrequested work.
- **backburner:** check it only when active work starts or changes scope so that doing both is worthwhile; age or a shared repo is not enough.

Raise a shared hold once, as one group, not as a nag per session.
Raising a hold is not approval to unpark it, and a prompt Cullyn dismissed stays dismissed.

Sessions idle more than 7 days and not parked show as Stale.
PM re-evaluates or respawns stale sessions by hand.
