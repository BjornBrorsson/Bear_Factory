# Included quota reservation ledger (inactive stage 1)

This is an isolated **synthetic-only** Linux local authority candidate. All public
results contain `dispatchable: false`. There is no CLI, HTTP handler, scheduler,
provider adapter, account access or worker launch wired to it. Do not initialize
it in an existing deployment. Tests use synthetic opaque identifiers only.

## Contract

- One dedicated coordinator-owned local filesystem root, single authoritative
  ledger for every factory process. Workers on other hosts must eventually use
  authenticated coordinator IPC rather than their own copies. A model has one
  explicitly verified provider/account/bucket mapping. All models sharing a
  bucket use identical window policies. Overlapping provider buckets and all
  applicable short/daily/weekly windows must be resolved by trusted provider
  metadata before integration; guessed mappings are not safe.
- Explicit initialization creates a durable authority marker. Subsequent
  operations never recreate a missing ledger. Same UID only, Linux-only,
  disjoint private roots, owner-only permissions, no symlinks, no unsafe
  ancestors, bounded records, and canonical snapshot checksum. All state
  transitions read the current disk state behind one exclusive mkdir lock.
  Complete snapshot is written to a new exclusive 0600 file, fsynced, atomically
  renamed, and directory fsynced before a result is returned. Initial
  publication uses an exclusive hard link. A write failure retains the lock;
  a crash-left lock or orphan temp fails closed. No elapsed-time/PID lock
  stealing, cleanup, compaction, or automatic reinitialization. An operator must
  investigate any uncertainty before recovery. Use a local filesystem with
  supported POSIX atomic rename and fsync semantics, not an arbitrary network
  mount. Checksum detects accidental corruption, not a malicious same-UID writer
  or restoration of an older backup. Provision one root/authority and trusted
  coordinator UID externally; do not allow runners to modify it.
- A conservative reserve is one transaction over all exact applicable reset
  windows. Existing active holds across projects/models count in full even
  if usage already includes some of them. Independently ceil used, each request,
  and reserves to integer micro-percent; floor hard ceilings. The existing
  advisory pacing function remains pure and is used only for planning. No work
  means no hold. A candidate is held only inside the authority with exact
  canonical observation/estimate digests, work ID, model/account/bucket,
  caller-supplied exact plan digest, runtime and resets; replays return the
  original informational state rather than a new hold. A separate trusted
  collector verifier authenticates an observation before work
  verification; valid latest quota is persisted even when the work estimate,
  horizon, authorization, duplicate, no-work request or terminal coverage proof
  is rejected. A trusted contradictory newer/equal observation fences older
  claims until strictly newer valid data arrives. The first trusted unavailable
  or malformed observation also creates a durable per-bucket fence without a
  usable snapshot, so delayed older data cannot initialize that bucket. A
  same-timestamp snapshot is immutable: its exact canonical digest must match
  or it is a contradiction, including a changed source or optional field with
  identical arithmetic. Replaying the original digest cannot clear the fence. Claims bind the original
  model-specific observation/estimate digests and the exact latest canonical
  shared-bucket observation digest (only the model alias is normalized, because
  the mapping explicitly proves a shared bucket). Earlier claims whose exact
  shared snapshot is no longer current cannot proceed. The future trusted plan
  verifier must bind this digest to exact authorized objective, revision,
  isolated cwd, provider and operation. Unknown scopes, conflicting policies,
  stale/future evidence, regressions, unsupported resets and clock rollback
  fail closed. Same-window usage cannot decrease; changed reset only allowed
  after the reported prior reset and with no unresolved bucket holds. Rolling
  reset drift and uncertain provider estimates deliberately block rather than guess.
- State transitions are synthetic `held → claimed → ambiguous/terminal →
  reconciled`. Before any hypothetical external send, a future dispatcher
  must acquire its durable claim fence. This implementation only simulates that
  transition; the returned result is never an execution credential. There is
  no automatic send/retry. Claim requires current exact observation timestamp,
  original plan digest and enough time before all resets. Expiry is a launch
  deadline, **never** a release of reserved usage. Held-only explicit
  cancellation releases a never-claimed hold; claimed, ambiguous and terminal
  states remain held in full across timeout/process loss. Terminal proof alone
  does not release quota. Reconciliation also needs a fresh post-terminal
  observation of the exact scope/window epochs and a trusted positive correlation
  verifier which demonstrates the charge is reflected and within bounds.
  Aggregate quota movement, a later timestamp alone, or a provider exit code
  is not proof; synthetic callback fixtures are not a real verifier. An
  unresolved hold crossing any reset blocks the bucket. No cross-reset
  reconciliation authority or automatic release is implemented.

## Explicit non-goals / prerequisites

Before any live activation: independent code/security verification; real exact
personal subscription/account/entitlement attestations and measured upper bounds;
provider-side no-overage/no-paid-fallback setting verification (including all
model modes and actual inference calls); authoritative provider bucket mapping
and live collector provenance with exact reset epochs; atomic shared IPC and
runner/lease confinement; exact per-run terminal & usage correlation evidence
and safe handling/stop on measured bound overruns; authenticated launch fence
and cancellation/terminal tracking through provider process loss; independent
operator recovery, rollback protection and bounded retention/rotation strategy.
Unknown terminal consumption cannot be reclaimed just to improve utilization.
No hard provider cap or actual protection from unknown external/manual activity
is claimed. This advisory candidate must never bypass existing ticket, review,
owner and deployment gates or be wired to operations until independently approved.

## Synthetic verification

The suite runs with no third-party service or network calls and creates fresh
temporary owner-only directories. It covers shared-model child-process race,
all-window atomic reservation and exact replays, integer rounding, stale and
regressed observations, reset drift/rollover with unresolved holds, terminal and
coverage proof stubs, expiry, corrupt/missing state, explicit initialization
guard, configuration mismatch, clock rollback, orphan files and crash-left lock across
processes. It includes a regression for the prior stale-claim defect: a trusted
higher quota observation survives rejected longer-runtime near-reset work,
invalid estimate, rejected work authorization or coverage, and no-work; the
prior held work cannot claim after reopening. Forged observations do not poison
valid holds and trusted reset contradictions fence until newer valid evidence.
The suite also covers exact-snapshot ABA replay, equivalent snapshots across
verified shared-model aliases, and startup unavailable followed by older/equal
valid data then strictly newer recovery. Snapshot format is version 3; no migration of the prior inactive synthetic
format is supplied. This is not a real provider/no-overage or power-loss
durability test.
