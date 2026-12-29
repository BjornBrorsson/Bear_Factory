# Codex app-server protocol candidate (disabled, read/plan only)

This module is a small, unregistered protocol seam, **not an execution adapter**.
It does not spawn Codex, call login endpoints, read credentials, reset or buy
credits, register a provider, dispatch an agent, or persist account/session data.
The transport may issue the documented read methods only; its JSON-RPC
request/result correlation and notification handling are the host's responsibility.
It must be bound to one trusted, local, pre-authenticated app-server connection.
No external token mode, HTTP bearer access, raw credential files, endpoints, or
session transcript reading is required.

Reference: [official Codex app-server documentation](https://developers.openai.com/codex/app-server/).

## Strict defaults and known limitations

- Both reading and mutation **planning** are off unless explicitly enabled by
  private host configuration. The host supplies the exact personal ChatGPT email
  and supported plan (Plus or Pro), never by inference from ticket content.
  API-key/alternate-provider/work plan or unknown identity is denied. Account
  is verified with token refresh disabled before and after reads.
- The host supplies independently authorized, canonical local worktree paths.
  Inventory is limited to the exact cwd, OpenAI provider and supported user
  session sources. The list uses state-database-only mode, not JSONL scan/repair.
  Only ID, cwd and runtime status are returned; no title,
  preview, history, raw errors or account identity is emitted. A thread must be
  explicitly adopted in a private exact thread/cwd binding before direct
  inspection or planning. Active mutations require the exact active turn ID.
- Only a known metered bucket with both the 300-minute and 10,080-minute
  windows, percentages and non-expired reset timestamps supports admission.
  Both windows require positive requested quota and safety margin; the observed
  usage plus other reservations, requested amount and margin must be at most
  the configured ceiling (never above 95%). Both runtime windows and the current
  clock are validated again; malformed/non-finite values cannot pass. A live
  atomic lease must match the exact private account, plan, cwd, model, quota
  bucket and expiry. A provider-reported conflicting plan is rejected.
  The coordinator must supply
  trusted proof of owner authorization, isolated runner, included-standard
  model and disabled extra spend. A stale/unknown reading or unverified
  overage policy fails closed; the display-only capacity snapshot is not a
  substitute. No automatic reset credit consumption.
- Each mutation result is an **undispatchable plan**, not authorization, a
  provider response, an idempotency receipt or proof that anything ran. The
  protocol has no mutating request methods. No actual cancellation is claimed.
  The interrupt plan is available for an explicitly adopted exact active turn,
  independent of exhausted quota. Steering requires verified existing-turn
  policy, because that API cannot change the active turn's service tier, model,
  cwd or sandbox.
- Window admission is an estimate, **not a provider-enforced turn cost cap**;
  a turn might overshoot its reservation. Unknown model-to-bucket mapping,
  unknown paid fallback state or missing quota must inhibit dispatch.

## Requirements before a live executor

1. Persisted private host/account/workspace/thread binding; separately reviewed
   stdio transport for the installed official CLI (no credential collection);
   reject API key and gateway overrides. Verify canonical paths and physical
   isolation, symlinks, personal-only account and paid fallback protection.
2. Connect existing persistent BudgetManager under one authoritative
   account-scoped admission lock; atomic reserve before dispatch, wait for
   explicit completion or interruption, reconcile actual quota and retain
   unknown reservations. Do not retry ambiguous mutations. Re-read identity,
   exact current scope, active turn and quota immediately before dispatch.
3. Version/feature negotiation and installed schema checks, allowlisted
   standard model/bucket mappings, explicit turn bounds and transport timeouts.
   Stop on stale counters. Never enable fast/priority/paid fallback or consume
   earned reset credits automatically. For active steering verify actual turn
   policy and completion evidence; never infer active state from a list entry.
4. Implement server notifications, structured results, error/cancellation
   receipts and deny any requested approval outside the authorized sandbox.
   Explicitly disable unauthorized tools/network and isolate the process; the
   planned workspace-write sandbox alone is not a full data boundary.
5. Register no live provider until a separate reviewed pilot verifies all
   above with real account quota and exact isolated workspace.

The test fixture uses only synthetic metadata and a fake RPC transport.
Run `npm run build && node dist/codexAppServerProtocolTests.js` in a normal
development checkout with dependencies installed.
