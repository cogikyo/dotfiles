# Claude subscription accounts

`accounts.ts` fixes the account identities and credential directories.
`anthropic` is Trend at `~/.claude`, `anthropic-personal` is Cogikyo at `~/.claude-cogikyo`, and `anthropic-cullyn` is Cullyn at `~/.claude-cullyn`.
The user logs in or repairs auth with `claude-auth trend`, `claude-auth cogikyo`, or `claude-auth cullyn`.
Agents must not read credential files or change account state.

## Request and credential ownership

`index.ts` registers account-bound HTTP hooks, adds the Claude system identity and cache hints (1h for root sessions and builders, 5m for other children), and tracks rejected long-context betas per account and model in memory.
`headers.ts` builds request headers from local settings and the vendored model and beta rules.
At startup, `index.ts` detects the CLI version with `claude --version` unless `ANTHROPIC_CLI_VERSION` is already set.
Detection failure logs a warning and keeps the vendored `ccVersion` default.
`claude-auth/` holds request transforms, signing, beta rules, and model configuration from upstream 2.2.1.
Keep vendored files byte-identical when updating them, and put local policy in the wrapper modules.
`transforms.js` is the exception, so carry its local changes over when updating:

- `transformResponseStream` sends all complete events in one chunk, because one chunk per event slows Claude when the server is busy.
- It also passes a cancelled response on to the upstream request.
- The system text move keeps its cache breakpoint.

`credentials.ts` reads `.credentials.json` from the fixed account directory and refreshes expired or rejected tokens.
It locks refresh per account, re-reads disk under the lock, and adopts a token refreshed by another process before exchanging the old one.
Refresh writes preserve other JSON fields and file mode, with an atomic rename only if the prior access token still matches.
Every five minutes, and once at startup, each account refreshes a token that expires within one hour, so idle accounts stay signed in.
The check reads only the local file; when refresh succeeds, network use is one refresh per token lifetime.
A failed early refresh keeps the current token, logs the HTTP status and OAuth error code, and retries on the next check.
When refresh fails for an expired or rejected token, `credentials.ts` runs one tool-free `claude -p` Haiku call with the account's `CLAUDE_CONFIG_DIR`.
If the CLI writes a different, fresh access token to the credential file, the plugin adopts it.
CLI recovery runs at most once per account every 15 minutes across processes.
Refresh locks (`claude-auth-refresh-<digest>.lock`) and recovery markers (`claude-auth-recovery-<digest>`) live in `~/.local/share/opencode/` regardless of XDG overrides.
This fixed path matters when testing with an isolated V2 data directory.

Missing credentials or terminal refresh failures that CLI recovery cannot resolve return an authentication error with the account's login command.
Transient refresh failures return a rate-limit error with a retry hint unless main-session failover succeeds.
Authentication errors do not move a request to another account.

## Usage caps and failover

`pool.ts` ranks eligible accounts for new sessions, pooled lanes and account failover.
Among accounts with fresh usage and a weekly reset time, overclock comes first, then the largest gap between the percentage of the week elapsed and the percentage used.
Accounts without a usable weekly reading come last.
Root placement and failover never choose Trend, but a [default model](../README.md#default-model) can name it.
Pooled lanes treat Trend's 5-hour window as full at 90%, while HTTP failover uses 100%.

On the home screen, `ctrl+m` ranks the main accounts by weekly pace for a new session.
In an existing session, `ctrl+m` and the session model picker prefer fresh usage and the soonest weekly reset.
Both controls fall back to Trend only when both main accounts are capped.
On an idle resume, [lanes](../README.md#lanes) keeps an open account and moves a capped lane to another open account.
If none is open, an unrestricted lane tries Cursor, then the shared model queue.

Usage-cap 429s trigger failover; Cogikyo and Cullyn main sessions also fail over on transient credential failures.
A usage-cap 429 marks the account capped in server memory until its reset.
`pool.ts` owns the mark, so failover and lane picks agree, and a usage cache caps an account only while fresh.

Main-session failover uses the ranked Cogikyo or Cullyn pick and saves the account only after a successful HTTP response, preserving model and variant across restarts and cap resets.
Persistence skips title and compaction requests, pinned sessions, and user model changes made mid-request.
The new account writes its prompt cache twice: once for the resent request OpenCode built for the old account, and again for the next request, which OpenCode builds for the saved account with a new `# Your Model` line and thinking blocks.
Lanes keep a replacement until it caps, so their prompt cache stays warm; Trend roots keep one only while the original account's cap mark lasts.
A Trend root that follows a default naming a Claude account saves the replacement as main sessions do, and the default brings it back when the named account reopens.
This HTTP failover can use a different account without changing the child session's selected provider, whatever its `fallback` list.
Either drops a replacement that is capped or unavailable.
If every alternative is capped or lacks usable credentials, the original 429 is returned.
The account hook marks that primary request as capped until the next primary Claude request in the session or the cap expires.
The [session retry hook](../README.md#quota-recovery) handles model changes after account failover.
Missing credentials alone do not trigger the switch.

## Verification

Run `bun run check` from `config/opencode` for local type, lint, and format checks.
Code run from an agent's shell cannot load Claude credentials through the plugin.
Test harnesses, and any server started there, get an authentication error that says to start OpenCode from a normal terminal.
Credential refresh and signed live requests require separate user-approved verification because they can write real account files and refresh locks.
