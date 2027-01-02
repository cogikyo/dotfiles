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

Only the Claude CLI renews tokens and writes `.credentials.json`.
All loaded locations share one timer and one renewal at a time per account.
The first location checks the file at startup and the last one to unload clears the timer.

`credentials.ts` schedules renewal **4½ minutes before expiry**, inside the CLI's 5-minute window.
If the account is already in that window, renewal starts immediately.
Requests also renew rejected tokens and those with a minute or less left.

Under a per-account lock, the plugin checks for a fresh token from another process before running tool-free `claude -p` with Haiku and the account's `CLAUDE_CONFIG_DIR`.
It uses a new, fresh token even if the CLI then fails, since Haiku can hit a quota after renewal.
If the CLI succeeds without rotating a still-usable token, renewal waits until the last minute or a 401.

On failure, the server logs the CLI exit details and short, redacted output excerpts.
Transient failures allow one early retry after two minutes while the token is still usable.
Otherwise, processes share a 15-minute cooldown.
A terminal login error stops further attempts with that refresh token.
While credentials are missing, dead or failing, the plugin checks disk every minute so it can pick up a new login and notify [Revive](../README.md#revive).

An isolated V2 data directory does **not** isolate refresh locks (`claude-auth-refresh-<digest>.lock`) or recovery markers (`claude-auth-recovery-<digest>`).
Both live in `~/.local/share/opencode/` regardless of XDG overrides.

## Usage caps and failover

Before sending, the hook skips accounts with a fresh cached cap or a live cap mark.
A usage-cap 429 marks the account capped in server memory until reset.
On a cap, missing login or transient refresh failure, the hook tries the remaining open accounts.
Only a user's **workflow account pin** (`workflowAccount`) locks a child to one account.
A [root model pin](../README.md#default-model) prevents saving a switch but still allows another account to serve the request.

`pool.ts` shares these marks and the weekly pace ranking with [lanes](../README.md#lanes).
Cached usage counts toward caps only while fresh.
Accounts without usable weekly readings rank last.
HTTP failover treats Trend's 5-hour window as full at 100%, pooled lanes at 90%.

Automatic root placement and failover prefer Cogikyo and Cullyn by weekly pace.
Trend is the fallback when neither main account can serve the request.
When both mains are capped, a pooled root saves the listed main that reopens first and sends through Trend.
It saves Trend only if neither main lists the model and variant.

- **Cogikyo and Cullyn roots** save a switch to the other main account after a successful primary response.
  A switch to Trend leaves the session model alone until a main account can serve it again.
- **Explicit Trend roots** return to Trend when it has room and usable credentials.
  A root following a named Claude default saves the replacement instead and returns when the named account reopens.
- **Children** rank all accounts together and keep a working replacement to preserve the prompt cache.
  HTTP failover can change accounts regardless of `fallback` without changing the child's selected provider.

The hook never saves a switch for titles, compactions, pinned sessions or mid-request model changes.
Saving a switch costs two cache writes on the new account: the resend built for the old account, then the next request with a new `# Your Model` line and thinking blocks.

If no open account has usable credentials, a missing or dead login returns a 401 with the login command.
Transient failures alone return a 429 with a retry hint.
Both can trigger [Revive](../README.md#revive).

If all accounts are capped or a live usage-cap 429 leaves no usable alternative, the hook reports the cap.
For a primary request that wasn't aborted, it records exhaustion until the session's next primary Claude request or cap expiry.
[Quota recovery](../README.md#quota-recovery) handles model changes after account failover.

## Verification

Run `bun run check` from `config/opencode` for local type, lint and format checks.
The plugin refuses credential reads in an agent's shell, including in test harnesses and servers started there.
The authentication error calls for starting OpenCode from a normal terminal.

Get separate user approval to test credential refresh or signed live requests.
Both can write real account files and refresh locks.
