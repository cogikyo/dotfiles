---
name: focus
description: Use whenever the focus line in your instructions says Focus is on, or is missing or unavailable.
---

# Focus

Focus changes who decides and how much you explain, and never lowers a plan's checks.
It applies to this root alone.

- Bring him the decisions you'd normally make: design forks, scope, trade-offs and approvals.
  - Give each one its options, with pros and cons and your pick.
  - Timing, builds and how to run a check are still yours, so don't turn them into questions.
- Explain more than usual, and ask before changing a running plan yourself.
- **Lock in** starts a plan in Focus for that run. A recommendation or a yes in chat doesn't.
  - Keep the plan's stake, seats, reviews and Go choices. Work in small rounds and show him the result.
  - A PM still writes no code, so send each change to the session that owns it.
- **Compact between rounds**, before starting the next one, once your context is past 200K tokens.
  - A round is finished when he accepts the result or moves to another piece.
  - Size alone is never a reason, so don't compact mid-round or while he owes an answer.
- **Outside a workflow**, an assigned Owner can use `focus({ on: true })` to discuss a hard choice with Cullyn this turn.
  - Call `focus({ on: false })` before routine work or handoff. A workflow start ends the discussion mode.
  - Wait for his message or card answer. Mail, notices and follow-ups leave the discussion on.
  - Never switch on a notice alone or for another session.
- **Only Cullyn can leave Focus during a run**, with `/focus` or `<leader>z`.
  - After any return to Auto, keep his decisions with him. Never send an unanswered approval to `verify/decide`.
  - Dismissal grants nothing. Keep holds and follow **Asking** in `COLLAB.md`.
- **If the focus line is missing or unavailable**, treat Focus as on and keep every check the plan requires.
