# Provider CLI capability protocol candidate

This is a disabled, isolated planning seam, not a registered RunnerAdapter.
It does not replace existing provider presets, launch a process, invoke a
provider account endpoint, modify provider settings, authenticate, read
credential stores, or spend model quota. All read/action plans explicitly
declare `dispatchable: false`. The only injectable operation is a narrowly
allowlisted installed CLI version/help probe. Never run capability probes
through a shell or invoke prompts as a fallback.

## Official capabilities and conservative handling

| Provider | Documented controls | Candidate |
|---|---|---|
| Devin Local | account status, session list, free model catalog, exact resume, local sandbox where supported | Discover declarations in installed help. Read plans only when declared. Require macOS/Linux native sandbox (Windows CLI does not imply a native sandbox), actual Free standard model catalog, exact runner/account, isolated workspace and lease. |
| Devin Cloud | cloud identity, persistent remote sessions and remote messages/termination via supported cloud interfaces | Cloud identity read plan only where installed help advertises it. No launch, resume, stop or free-model assumptions. Separate exact remote repository/organization, overage controls, ownership and lifecycle/termination are required. |
| Claude Code | account status, background session inventory, exact conversation resume, background stop, interactive usage | Personal subscription authentication and fresh quota must be established on the actual local runner. API-billed, unknown or signed-out auth is denied; no headless /usage-as-prompt. Resume uses full conversation UUID only; stop uses a distinct explicitly adopted background-job ID. |
| Antigravity | CLI account/login status, usage JSON, exact conversation continuation; supported OS sandbox | Only plan commands/flags declared by installed help. Never assume a newer `usage` command works on an older CLI. Account identity may not be exposed by status alone. Require actual local auth, sandbox and disabled overage. Global saved-conversation listing is withheld pending a scoped metadata boundary. |

References:
- [Devin CLI commands](https://docs.devin.ai/cli/reference/commands)
- [Devin Cloud CLI](https://docs.devin.ai/cli/cloud)
- [Devin model entitlement](https://docs.devin.ai/desktop/models)
- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
- [Claude background sessions](https://code.claude.com/docs/en/agent-view)
- [Antigravity CLI reference](https://antigravity.google/docs/cli/reference/)
- [Antigravity headless mode](https://antigravity.google/docs/cli/headless/)
- [Antigravity quota](https://antigravity.google/docs/cli/commands/usage/)

Version text alone doesn't enable anything. Help parsing intentionally fails
closed on unrecognized output layout or flags. Check exact installed flag
semantics as well before integrating; presence alone cannot prove functioning
sandbox or permissions. No model inference is used for discovery. Read plans
must be separately authorized. The scoped session-read planner binds Devin's
current-directory list to the exact authorized process cwd and appends the
exact cwd for Claude, never execute a dangling `--cwd`. Antigravity's
global conversation list is not exposed as a read plan. Some session list
responses include previews, titles or local metadata; a future collector
must strip them before returning or persisting any records.

## Trust boundaries and limits

A private coordinator, never a ticket or public config, provides exact
provider variant (local/cloud are different), runner, personal account,
plan, independently canonical worktree and explicitly adopted session
binding. Account proof must be current from the actual local CLI; a browser
login cannot make a signed-out local process eligible. Browser quota may
supplement an independently matched account only, not authenticate it.
Manual, unknown, stale, unbound, API-billed or other-account evidence fails
closed. Model and bucket entitlements must be externally verified from
provider data, not guessed from a display label. For free local Devin the
fresh verified Free standard model entitlement and rate availability are
required (no fabricated percentage window); no implication about Devin
Cloud or bundled cloud credits. For subscribed models both five-hour and
weekly provider windows and real resets must be available. The admission
check counts other held reservations, the current reservation and a positive
margin in each window against at most 95%. It does not impose a real
provider-enforced hard turn-cost cap. An atomic externally held lease covering the full planned timeout is
mandatory even for free local models. The host must prove renewal/hold until
actual terminal state and no automatic retry after timeout; uncertain
termination retains the reservation.

Fresh observations expire after one minute. Plans are not executable or
receipts; reverify everything immediately before use under the authoritative
persistent BudgetManager and account/worktree/session lease. No automatic
retry/resume or paid-priority/fast fallback; a trimmed leading slash is rejected
rather than allowing slash/skill expansion, and Antigravity disables expansion
when the installed help declares the flag; no shell string interpolation,
trust bypass, unsafe permission flag, account switching or raw token access.
Local execution declarations request bounded time, safe permission modes
and sandbox where documented. They are not sufficient evidence of a complete
OS data boundary: verify actual physical isolation, credential and endpoint
overrides, environment, tool approvals, subprocess tree and cancellation.
Antigravity's session settings override disables AI-credit fallback; this
still requires externally verified no-extra-spend credentials/settings.

The candidate does not support a generic message into an arbitrary existing
active CLI session. Provider-specific interactive attachment or documented
ACP/session control needs separate reviewed integration. Claude stop may
not stop every background worker; a future executor must check completion,
not equate a command return with actual termination. Devin Cloud continues
after CLI exit; stopping an owned local process is not remote cancellation.
A future executor must implement real notifications/status, bounded duration,
idempotency, exact session/repository identity, actual usage reconciliation,
and separate no-overage proof before registration. Quota collection should
remain read-only and must not silently switch to a different account.

Synthetic tests: `npm run build && node dist/providerCliProtocolTests.js`.
