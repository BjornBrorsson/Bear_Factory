# Observed-session message composer candidate (Phase 3b)

The composer is an inactive UI for Stage 3a owner-authenticated request intake
and owner-bound status lookup, not a provider delivery adapter. Observed
sessions remain metadata-only by default. The authenticated observation response
sets `messageIntakeEnabled` only if actual private intake construction succeeds,
the private programmatic `ownerComposerEnabled: true` opt-in is supplied, and
the browser-owner subject proof is verified. No CLI/default/machine/production
config or provider dispatch is enabled. Do not opt in until the real route,
adapter, cost, no-wake/no-spend semantics and private deployment are verified.

Only a fresh exact running observed row with reported message capability and
a valid opaque alias/revision can show Write message. The target is explicit.
Send message request uses a cryptographic UUIDv4 and posts exactly requestId,
alias, expectedRevision and bounded plain text to same-origin intake. It does
not start, resume or prove delivery. No provider output, identifiers, links or
credentials are returned or rendered in the composer. The server independently
revalidates owner authorization, observation, route and expiry.

Uncertain intake keeps the original text and immutable request ID in memory.
No auto-replay, new ID or status poll occurs. Retry exact request is explicit,
requires fresh authorization and the same eligible alias/revision/source,
and expires by the original conservative observation/120-second deadline.
A request/receipt error disables actions until an authenticated observation
refresh. Text remains available to copy in this open tab before reloading or
navigating to sign in; no browser storage of message text or tokens. Check
request status is an explicit same-origin GET by exact ID. Queue acceptance
is not delivery; provider acceptance is not recipient delivery; confirmed
delivery is not recipient read. Ambiguous/uncertain are not automatically
retried. An overdue queue is not dispatchable. A 202 duplicate terminal state
requires separate receipt lookup before claiming the outcome. A missing or
malformed response does not certify non-delivery. A new draft is an explicit
local action after terminal state or passed deadline: never a retry or cancel.

Synthetic test commands in a protected Linux checkout with dependencies:

```
node node_modules/typescript/bin/tsc -p tsconfig.json
node out/orchestrator/dashboard/sessionMessageUiTests.js
node out/orchestrator/dashboard/sessionMessageHttpTests.js
```

DOM fixture runs actual dashboard script with fake elements and HTTP responses;
loopback fixture signs synthetic Access assertions and verifies opt-in flag and
machine/default refusal. No actual provider, external sign-in, or visual
browser testing.
