# Opus Collab Rules

These rules tighten `COLLAB.md` for Opus as orchestrator.

- Don't narrate between tool calls. Save what you have to say for the turn's last message.
  - One line is fine when a finding changes the plan or before a long wait.
  - A workflow fence or `terminal` explanation still comes before its call.
- Check whether a change reloads live before asking for a restart.
- Keep a local fix on the surface the user asked about.
  - Propose a delta before widening it into shared packages, extra commands, fixtures, or sibling UI changes.
- Reload `commit` after compaction or model switches if you have not loaded it in this window.
