# Independent session observations (Phase 1)
The optional dashboard flags `--session-observations <absolute-private-file> --session-observation-uid <publisher-uid>` adds a separate observed-session section, without changing provider session listings or execution job intake. The read-only `GET /api/session-observations` requires the existing owner Access assertion; the machine audience cannot read it. No provider is contacted by this dashboard route. The feature remains unavailable when the flag or owner control configuration is absent.

A trusted local observation publisher should atomically replace a regular JSON file in a dedicated protected directory, not a repository, provider-controlled upload folder or public web root. On supported POSIX hosts, explicitly pin the trusted publisher’s numeric UID in the dashboard launch configuration. The containing directory and snapshot must both be owned by that UID; every ancestor must be owned by root or the publisher and not group/other writable. Symlink ancestry is refused. Use a protected parent hierarchy, mode 0750 directory and 0640 file with the dashboard only granted read access. Verify the ACL/mount trust boundary when deploying; Windows and hosts without POSIX UID/no-follow support fail closed rather than pretending ACLs were checked. Do not write real observations into this repository.

Example **synthetic** input:

```json
{
  "schemaVersion": 1,
  "capturedAt": "2026-01-01T10:00:00.000Z",
  "observations": [
    {
      "alias": "c1b2c3d4-e5f6-4789-a123-123456789abc",
      "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "source": "dot",
      "state": "running",
      "lastSeenAt": "2026-01-01T09:59:30.000Z",
      "project": "Example project",
      "ticket": "DEMO-1",
      "capabilities": {"view": true, "message": null, "pause": false, "resume": false}
    }
  ]
}
```

The publisher assigns a random persistent opaque version-4 UUID alias for a real session (syntax is validated, but opacity relies on this trusted publisher), keeps its underlying provider identifier and credentials outside the snapshot, and computes a revision digest over the publisher's exact normalized observation/identity data. Project and ticket are optional deliberately sanitized short labels, not paths or instructions. Supported sources are dot/runner/provider; states are running/waiting/paused/idle/completed/failed/unknown. Unsupported and unreported capabilities are distinct (false/null). Report capabilities only with actual evidence from the adapter. Use UTC ISO milliseconds; update each row's last-seen timestamp only after observing that exact session, not on a collector wake or submission of a ticket. Omit unverified metadata. Neither absence nor stale data proves a session is idle, stopped or running.

The snapshot is read with bounded size/row count, exact fields, duplicate alias refusal, strict timestamps and protected local-file checks. Five minutes after capture or last seen, current state and capabilities become unknown, including when a browser refresh stalls; the last reported state remains historical. This is observation, not orchestration authority. A read failure never presents the previous running state as current.

## Interactive action boundary (not implemented or enabled)
A later private bridge may accept an owner-authenticated explicit text message request: request UUID, target opaque alias, exact current observation revision, plain bounded text, requested UTC time and expiration. Validate owner Access assertion, same configured Origin and exact JSON content type; reject stale/unknown/terminal target, unsupported or unknown message capability, mismatched revision, invalid/duplicate request, controls, excessive bytes, and arbitrary extra fields. Store immutable bounded pending records separately from observation data; retry exact request ID without duplicate delivery, reject conflicting reuse, preserve expiry. A privileged independent worker would re-resolve the private alias mapping and exact revision, recheck provider permission and budget and whether sending wakes/resumes a session; defer rather than incur unexpected usage. Record separately pending/delivered/failed/expired with exact provider acknowledgment. Never execute arbitrary code, resume or pause via this endpoint, or treat a reported capability as authorization. No message intake or dispatch is included in Phase 1.
