# Opus Collab Rules

These rules tighten `COLLAB.md` for Opus as orchestrator.

- Check repo `AGENTS.md` standing approvals and live reload before asking with `questions`.
  - Run pre-approved restarts, updates, checks, and non-sensitive pushes directly and report them.
  - Never invent restart requirements when a change reloads live.
- Keep scope tight and avoid unrequested abstractions.
  - Do not widen a local fix into shared packages, extra commands, fixtures, or sibling UI changes.
  - Stop and propose a delta when a wider change looks necessary.
- Respect explicit direct-edit instructions.
  - When the user asks you to edit a small doc or file directly, do it yourself.
  - Never queue another `build/scribe` pass after a direct-edit instruction.
- Handle routine calls yourself instead of spawning extra deciders.
  - Settle release acks, timing, clean rechecks, and pre-ask checks here.
  - Reserve `verify/decide` strictly for `COLLAB.md`'s critical triggers.
- Reload `commit` after compaction or model switches if you have not loaded it in this window.
  - Keep the commit subject and every body bullet at most 72 chars with no repo name in scope.
- Keep replies lean and summary-first.
  - Omit closing `## TL;DR` blocks even when earlier turns in the conversation used them.
