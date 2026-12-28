# Claude subscription accounts

**Only the user** signs in or repairs a login.
Agents must not read credential files or change account state.
`accounts.ts` fixes each provider's directory and login command:

| Account | Provider             | Directory           | User command          |
| ------- | -------------------- | ------------------- | --------------------- |
| Trend   | `anthropic`          | `~/.claude`         | `claude-auth trend`   |
| Cogikyo | `anthropic-personal` | `~/.claude-cogikyo` | `claude-auth cogikyo` |
| Cullyn  | `anthropic-cullyn`   | `~/.claude-cullyn`  | `claude-auth cullyn`  |

## Request handling

The HTTP hooks add Claude's system identity and sign requests using local settings and vendored model and beta rules.
Rejected long-context betas stay excluded in memory per account and model.
[Cache hints](../README.md#anthropic) last 1 hour for roots and `build/general`, `build/scribe` and `build/owner` children, 5 minutes for other children.

Unless `ANTHROPIC_CLI_VERSION` is set, startup runs `claude --version`.
Failure logs a warning and keeps the vendored `ccVersion`.

Keep local policy in the wrappers and `claude-auth/` byte-identical to upstream `opencode-claude-auth` 2.2.1.
When updating, carry over these changes to `transforms.js`, the only exception:

- In `transformResponseStream`, batch all complete events into one chunk because OpenCode reads one per event-loop turn.
- Forward response cancellations upstream, including on errors.
- When moving non-core system text to the first user message, keep its cache breakpoint only if fewer than four others remain.

## Credential refresh

At startup and every five minutes, the plugin checks each account's `.credentials.json` locally.
It refreshes within an hour of expiry, normally one exchange per token lifetime.
Requests also renew expired or rejected tokens.

`credentials.ts` re-reads the file under a per-account lock and adopts a fresh token from another process before trying an exchange.
It writes by atomic rename only if the prior access token still matches, preserving other JSON fields and file mode.

A failed early exchange leaves the current token in place and logs the HTTP status and OAuth code when available.
Transient failures back off before retrying.
After a terminal failure, the `Credentials` instance remembers the rejected refresh token and skips further exchanges for it.

If renewal fails on a rejected token or one with at most a minute left, the plugin can run one tool-free `claude -p` Haiku call with the account's `CLAUDE_CONFIG_DIR`.
It adopts only a different, fresh access token written to disk.
Even failed CLI attempts count toward the limit of one per account every 15 minutes across processes.

An isolated V2 data directory does **not** isolate refresh locks (`claude-auth-refresh-<digest>.lock`) or recovery markers (`claude-auth-recovery-<digest>`).
Both live in `~/.local/share/opencode/` regardless of XDG overrides.

## Usage caps and failover

Missing credentials or unrecovered terminal failures return a 401 with the login command and never trigger failover.
Transient refresh failures return a 429 with a retry hint unless a Cogikyo or Cullyn root can fail over.

A usage-cap 429 triggers HTTP failover and marks the account capped in server memory until reset.
`pool.ts` shares these marks and the weekly pace ranking with [lanes](../README.md#lanes).
Cached usage counts toward caps only while fresh.
Accounts without usable weekly readings rank last.
HTTP failover treats Trend's 5-hour window as full at 100%, pooled lanes at 90%.

Automatic root placement and root failover choose only Cogikyo or Cullyn, though a [default model](../README.md#default-model) can name Trend.

- **Cogikyo and Cullyn roots** save the replacement after a successful primary response.
  The account, model and variant survive restarts and cap resets.
- **Trend roots** keep a replacement only while Trend's cap mark lasts.
  A root following a named Claude default saves the replacement instead and returns when the named account reopens.
- **Children** keep a replacement to preserve the prompt cache, even after the original cap lifts.
  HTTP failover can change accounts regardless of `fallback` without changing the child's selected provider.
  If the user picked a specific account on the workflow card, the child stops at that account's cap and needs the user's direction to switch.

Both children and Trend roots drop capped or unavailable replacements.
The hook never saves a switch for titles, compactions, pinned sessions or mid-request model changes.
Saving a switch costs two cache writes on the new account: the resend built for the old account, then the next request with a new `# Your Model` line and thinking blocks.

If all alternatives are capped or lack usable credentials, the hook returns the original 429.
For a primary request that wasn't aborted, it records exhaustion until the session's next primary Claude request or cap expiry.
[Quota recovery](../README.md#quota-recovery) handles model changes after account failover.

## Verification

Run `bun run check` from `config/opencode` for local type, lint and format checks.
The plugin refuses credential reads in an agent's shell, including in test harnesses and servers started there.
The authentication error calls for starting OpenCode from a normal terminal.

Get separate user approval to test credential refresh or signed live requests.
Both can write real account files and refresh locks.
