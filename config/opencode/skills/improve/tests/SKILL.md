---
name: tests
description: Use before writing, keeping, reviewing or deleting a test, whether you're building, reviewing or verifying a change.
---

# Tests

The repo's own test rules come first, including in work repos.
Within the approved scope, the agent doing the work decides which tests to keep, without asking.
Report which tests you kept, or that you kept none.

## What to keep

Keep a test for **settled behavior real callers rely on**.
When a fix resolves a reachable bug in settled behavior and a simpler design, type or lint can't prevent it, keep the failing case.
Tests pay off most on shared rules, state changes, timing, retries, parsing, round trips, money, data loss and access control.

Use a throwaway check under `/tmp/opencode/<task>/` for wording, trivial code, one-off scripts, drafts and UI still changing shape.
Skip tests that copy the implementation or only check their own mocks.

## Choose the strongest check

1. Prefer a simpler design, type or lint that makes the mistake impossible.
2. Otherwise test through the interface the caller uses, end to end when cheap.
3. Use a narrower test when the caller's path costs too much or can't expose the fault.

Apply **Falsify** and check that the test fails for the intended reason.

## Match the test to the risk

- **One known bug:** use one example.
- **Few possible inputs:** list them in a table or try them all.
- **Cached, optimized or rewritten code:** compare it with the simple version.
- **Slow responses:** inject a delay or replay a trace.
  Report what the simulation leaves untested.
- **Order, restarts or retries:** replay event orders with a fake clock and injected failures.
  Generate sequences only when a table won't do.
  Print the seed on failure and keep the failing sequence as a plain example.

A private directory isolates files but still shares the disk.
Get explicit approval before deliberately stressing a shared resource.
Ordinary checks need no extra approval.

Never touch live state, including real sessions, services or saved settings.
Never sleep on a real clock when a fake one works.
Go has `testing/synctest`, and Bun has `setSystemTime` for clock reads.
Name the risk that justifies a slow test.

Keep **one test per behavior**, named for the rule it protects.
Extend or replace an existing test before adding one.
When behavior changes on purpose, update its test in the same edit.
When the behavior goes away, delete its test.
