# Private mailbox → protected observed-session snapshot (inactive candidate)

This is a **read-only observation transport seam** for the Phase 1 dashboard. It does not collect real provider state, enable messaging, start a process, wake/resume a session, call a provider, consume credits, or write to GitHub. No production CLI, scheduler, adapter instance, credential, repository setting, or deployment is included.

## Trusted deployment boundary

A private application can call `publishObservationMailboxOnce(config, adapter)` from `src/orchestrator/sessionObservations/mailboxBridge.ts`. Configure exactly one private repository identity, canonical full name, default branch, relative JSON file path, protected local output file, numeric publisher UID and all other excluded roots. These are deployment inputs, never public defaults. The output must be the one dedicated Phase 1 snapshot file, not a shared action/receipt queue, project checkout, credentials directory, or public web root. The adapter is application-private and must be an authenticated, read-only client scoped to the expected private repository; implement actual response/transport size caps, deadlines, TLS validation, and no redirects. Do not fetch a URL, ref or path taken from untrusted mailbox JSON.

The adapter exposes only `repository(name, signal)`, `branch(name, branch, signal)`, and `file(name, numericRepoId, path, exactCommitSha, signal)`. A production adapter may use the expected repository metadata, exact default-branch metadata and GitHub Contents GET at the **immutable commit SHA**, rather than a mutable branch lookup. The file adapter returns the exact authenticated request binding:

```ts
{
  repositoryId: /* verified expected numeric ID */,
  repository: /* verified canonical full name */,
  ref: /* exact commit ref used in GET */,
  contents: /* untrusted API file response */
}
```

The binding is supplied by the trusted authenticated client from its actual validated request, not extracted from the mailbox file or provided by a browser. Neither this seam nor a Git blob hash authenticates the human author of a commit or proves session/provider state. Limit mailbox write access to the trusted observation publisher, verify repository visibility and access controls independently in deployment, and retain the private provider/session mapping outside the mailbox. Never use observation data as consent or dispatch authority. Stage 2/3 message gates remain separate; this candidate does not configure or enable them.

The bridge verifies repository ID, full name, private visibility, default branch, non-archived/non-disabled state; branch name and exact 40/64-hex commit SHA; the exact file path, file type and basename; base64 strictly enough to reject noncanonical bytes; bounded length and recomputed Git SHA-1/SHA-256 blob hash. Repository and branch are rechecked after the pinned read; a changed head is refused. No arbitrary URL, branch revision, raw provider identifier, token, or extra field is accepted in the Phase 1 observation JSON. The decoder rejects malformed UTF-8, BOM, duplicate decoded object keys, excess size/depth and arrays, then calls the current Phase 1 schema parser. UUID v4 syntax and a revision digest do **not** by themselves prove an alias is random or a real session; the trusted upstream publisher must issue random stable opaque aliases, accurate last-seen times, and sanitized optional labels.

Each request is bounded to 15 seconds (the injected adapter must honor AbortSignal); at most five read calls. The result exposes only published/unchanged/refused, a broad failure category, or the accepted capture time/staleness/row count. No raw remote exception, repository identity, credential, mailbox JSON, or session mapping is printed or returned.

## Protected publication and time

The output path must be absolute, canonical, and under a pre-provisioned dedicated mode 0750 or 0700 directory whose owner is the actual current Linux publisher UID. All ancestors must be directories owned by root or the publisher and not group/other writable, with no symlink ancestry. The output parent and file share the intended reader GID; a new regular, single-link file is mode 0640, exact publisher UID. The current Phase 1 reader already pins that UID. Do not grant the dashboard a writable group or an arbitrary alternate UID. Excluded roots must include all known other protected queues, credentials, repositories and web roots. Verify Linux mount/ACL and filesystem semantics in deployment; unsupported platforms fail closed.

The bridge keeps the exact validated original JSON bytes, including actual capturedAt and lastSeenAt. It never uses poll/fetch/submit time as an observation time, rejects future capture, does not invent running/idle sessions, and does not merge unrelated snapshots. A stale valid initial snapshot may be published **as historical**; the existing Phase 1 freshness rule ages it to unknown. On invalid/unavailable remote reads the existing valid local file is not replaced or touched; it retains its original age and naturally becomes stale after the five-minute freshness window. An unchanged valid poll does not rewrite it or update mtime.

A new capture must be strictly newer than the existing capture; same-time different byte records, older captures, a present alias with older lastSeenAt or changed observation identity at the same lastSeenAt, malformed existing files, and unsafe files are refused. An omitted alias is not a statement that a session ended. Per-alias comparison uses the current accepted snapshot, not historical rows that were omitted earlier; the trusted upstream publisher must maintain identity and real-time observation continuity. A deployment needs a single authoritative aggregate mailbox snapshot for all sources intended on this output.

Publication is serialized by a dedicated exclusive lock for the exact local filename. It writes a new exclusive no-follow temp file, sets the protected owner/group/mode, writes and fsyncs the exact bytes, checks the directory descriptor/ancestry and exact old file again, atomically renames and fsyncs the directory. Existing data is not truncated. Concurrent delayed older reads cannot overwrite a newer accepted snapshot. A cooperating same-UID publisher and root are the trust boundary (Node does not expose general openat/renameat semantics); this is not protection against a hostile root/publisher or mutable mount. A crash-left lock deliberately blocks writes; an operator must verify the old writer stopped before removing only that specific lock. An invalid existing output is preserved for operator diagnosis/quarantine, not blindly replaced. A crash/error after rename may leave the validated replacement present; a later read observes actual disk state rather than a fabricated success.

## Validation / what remains

`npm run compile`, `npm run build`, `node dist/observationMailboxTests.js` run synthetic authenticated-read fixtures with actual protected local files, exact SHA-1/SHA-256 verification, schema/UTF-8 rejection, repo/branch/path/ref mismatch and race refusal, stale/empty records, rollback, symlink/hardlink/mode/UID restrictions, busy-lock preservation and actual concurrent child-process publication. Existing `node dist/sessionObservationTests.js` checks the Phase 1 reader and owner-only dashboard endpoint.

Before real activation: independently review this exact candidate, configure the verified private read adapter and scoped credential through the existing private deployment workflow, verify mailbox publisher ACL/mapping and actual provider observation evidence, provision a protected output directory and reader group, check a real owner-only dashboard test with one synthetic observation, then actual authorized read-only observations. No private mailbox publishing, real provider calls, active routes, or infrastructure changes were performed for this candidate.
