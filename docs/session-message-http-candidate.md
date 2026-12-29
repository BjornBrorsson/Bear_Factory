# Session message HTTP candidate (Phase 3a, inactive by default)

This addition prepares a narrowly owner-authenticated **intake** transport and owner-bound receipt lookup, not a provider delivery service. No application CLI, service, example config or UI has been enabled. A normal Factory instance still returns 404 for this entire route family, including the machine API, unless a separately audited in-process application supplies all private bindings explicitly. The existing session observation UI remains read-only. This is not a promise that a provider can accept a message without resuming or spending money.

## Transport and private prerequisites

`POST /api/session-messages` accepts the Phase 2 flat request JSON (`requestId`, `alias`, `expectedRevision`, `text`). `GET /api/session-messages/<requestId>` returns a redacted status for that originating authenticated browser owner only. Query strings, unknown paths, methods, non-exact POST Origin, cross/same-site browser requests, duplicate security headers, non-JSON or unsupported encodings, oversized/invalid/duplicate-key input are refused. Existing loopback Host, cross-site, security/no-store headers apply first. Both routes require the existing signed Access assertion verifier, with exact owner email/audience/issuer, time and RSA signature validation; a separate message-proof check refuses machine-configured verifiers, empty subject and service-token common name. The owner proof is reverified after body read. A process-local, single-use grant binds the exact parsed request to that verified subject and expiry. Dedicated keyed digests bind verified issuer/audience/subject and JWT+request; raw JWT, email and subject never persist. A signed-in owner still must explicitly initiate the request in any future UI; no provider output or externally supplied callback is accepted as owner intent.

The `FactoryDashboardOptions.sessionMessageIntake` programmatic binding explicitly requires `enabled:true`, a canonical protected private message lane, enumerated disjoint roots, two distinct protected random keys (record and owner binding), and a trusted private route resolver. The existing pinned publisher observation file/UID and owner Access config are also required. The dashboard adds known project/queue/receipt/evidence roots to the exclusion list, but private deployment review must account for other mounts and queues. There is no production config reader, resolver, CLI argument, feature toggle UI or fake default. Invalid/missing bindings leave the endpoint disabled. The resolver is not inherently a proof: it must independently attest exact session/account/route/policy identity and supported message-only/no-wake/no-spend semantics, and the future external delivery adapter must revalidate immediately before any one attempt. Do not bind a real adapter until authenticated cost/no-wake guarantees are proven. No new provider/network actions are made here (existing Access public-key validation can fetch issuer certificates).

A successful 202 means an immutable request was queued or its exact idempotent retry found; it never means sent. `queued` with a passed `expiresAt` is overdue/not dispatchable; `provider-accepted` is not confirmed delivery; `delivered` is not recipient read; `delivery-uncertain`, `ambiguous`, `blocked`, `expired` are not retries. Future UI must render these distinctions and only show an explicit send control when its authenticated feature and exact fresh running row/verified route capability are available. No automatic retry or resend, and no UI wiring is included in this stage. Existing Phase 2 claim/outcome requirements apply unchanged.

## Verification

Run in a protected Linux checkout with cached project dependencies installed:

```
node node_modules/typescript/bin/tsc -p tsconfig.json
node out/orchestrator/dashboard/sessionMessageHttpTests.js
node out/orchestrator/sessionMessages/sessionMessageTests.js
```

The HTTP fixture starts the actual loopback dashboard with a synthetic RSA Access signing key, synthetic route and protected temporary records. It verifies default/invalid/machine disabled routes, signed owner and expired/service-like/wrong-identity refusal, exact origin/MIME/encoding/body limits and strict input, stale revision, immutable exact retry, subject-bound redacted status, no claim or receipt writes, and no actual provider calls. No DOM/browser send controls, remote authentication login or delivery tested. Main project test registration can follow independent integration review.
