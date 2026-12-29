# Test-build artifact metadata registry (inactive candidate)

This generic module is a read-only registry for **previously verified export
metadata**, not a build runner, artifact publisher, storage backend, transfer
service or dashboard endpoint. It never uploads/downloads bytes, creates cloud
resources, issues a link, changes billing or claims a build is available. All
status projections have `downloadable:false`. No provider API or real asset is
included.

## Manifest and evidence contract

One immutable metadata receipt per random UUIDv4 artifact ID and request ID;
repository uses its canonical numeric repository ID and exact 40/64-hex commit;
platform is allowlisted. Package filename is a restricted base name (ZIP,
TAR.GZ, TGZ, APK/AAB, DMG, AppImage); byte count (1..64 GiB) and SHA256
must be exact. The two permitted backend designations are `private-drive`
and `vpn-local`; the object reference is a random UUIDv4 in a future private
broker mapping, **not** a Drive file ID, a path, public/shared URL, signed link,
credential or provider secret. No config, repository names or private object
mappings go into public code. The receipt contains exact opaque export/test
receipt digests, publisher/grant digests, timestamps and expiration/retention.

The HMAC is local, domain-separated and only verifies signed metadata
integrity under a dedicated secret. It does not prove a real owner approved
the action, bytes exist, SHA was actually measured, export succeeded or tests
ran. A trusted host's separate evidence verifier must validate authenticated,
protected export and independent test receipts for the same exact artifact,
repository, revision, request, platform, filename, length, SHA, backend/object
mapping, and actual publisher grant. Export and test producers must differ;
authoritative receipt references, times and identity digest must match. The
private-object verification assertion is an observation at the recorded time,
not a real-time download availability guarantee. The prototype only specifies
this callback and tests synthetic evidence. Never implement it by trusting
unverified ticket text, provider output, caller booleans or public config.

## Private registry and future owner API

Provision a Linux dedicated broker UID root with exact 0700 mode, absolute
canonical and distinct from all queues/results, observation/bridge roots,
public checkouts and irrelevant home/personal paths. Supply every relevant
root in required `excludedRoots`; a real deployment must independently verify
mount and queue separation, since unknown roots cannot be discovered by this
module. Empty exclusions are suitable for isolated fixtures only. Files are
exact mode 0600, regular single-link canonical compact JSON, at most 16 KiB
each; at most 1,000 entries. The reader rejects unexpected entries,
duplicates (artifact, request, or backend/object), noncanonical/duplicate-key
JSON, wrong filename binding, future timestamps, wrong UID/mode, symlinks,
hardlinks and changing files. A bad record makes the scan fail closed.
It assumes a dedicated trusted same-UID broker, not a same-UID malicious
process or shared arbitrary write access.

No write or deletion API exists. A separately reviewed private broker must
publish by exclusive append-only, fsynced atomic operation, with exact
request/revision checks, no replacement, and retention preserving immutable
identity/de-duplication history. A valid HMAC plus protected read cannot
independently detect an authorized writer's past replacement of a record;
do not claim historical immutability until broker publication is implemented.
No automatic expiry/cleanup deletes files. The read-only status distinguishes
fresh verified metadata, stale metadata (one-hour freshness horizon), expired
(maximum seven-day download intent), and retention-ended (maximum thirty days).
A scan taking more than five seconds or crossing a lifecycle boundary is
rejected rather than projecting stale status. Future backend re-verification
and immutable superseding evidence need separate design; this version does
not extend deadlines.

The viewer callback is an explicit trusted abstraction, not JWT verification.
The future application must authenticate the real owner (exact Access
identity, issuer/audience and protected origin), reject machine-only callers
and externally supplied agent content as authorization, and verify owner
access before any registry metadata or link can be returned. Read authorization
is checked before scanning the protected store. The safe projection omits
object refs, backend, receipt refs, publisher and grant. Do not expose raw
receipts or write/delivery operations to browsers. A future short-lived
private download handoff must be independently authorized and restricted to
the exact verified object; no public link or unauthenticated tunnel, no source
checkout upload, no extra expenditure. Verify real artifact hash/bytes and
backend availability, storage permissions and expiry separately. Never serve
large package bytes through this registry.

## Synthetic verification

No account, provider, generated package or real object was accessed. With
local development dependencies installed, compile with the project tsconfig
and run `node out/orchestrator/artifacts/artifactRegistryTests.js`. The test file
is not added to the main runner until integration/review. Synthetic fixtures
cover strict schemas/size/lifecycle, identity/signature/evidence binding,
authorization order, expiry/staleness, duplicate IDs, file protection,
malformed JSON, mode, overlap and record-count limits. Independent review of
the exact candidate plus real owner/publisher/evidence/backend/expiry authorization
and complete project tests are prerequisites to enabling any feature.
