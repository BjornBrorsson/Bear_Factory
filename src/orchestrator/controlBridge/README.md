# Private control bridge (optional)

A durable command mailbox for trusted owners when a remote agent's local disk or session is ephemeral. This module is opt-in. It does not expose a public HTTP endpoint, start a model, shell out, start paid work or directly merge a branch. It reuses the existing policy-gated local ticket action and publication stores.

## Trust boundary

- Create a dedicated **private, non-archived** GitHub repository. Give only the intended controller the ability to create commands there. Configure its canonical owner/name, immutable numeric repository ID and default branch. The fetch worker verifies all three and private visibility on every run and before writes. Do not use a public/internal repository.
- GitHub Issues, not commit author fields, are the command intake. GitHub authenticates the issue creator; the worker checks the configured numeric actor ID **and** login. It requires an open issue, no PR, no comments, unchanged REST timestamps, and a second fixed GraphQL lookup confirming the same issue/body/author and no last edit or editor. No proof means no command. A command becomes irrevocable once verified and spooled; editing/closing an issue is not a cancellation mechanism.
- An optional private token should have read access to Issues and repository metadata and read/write Contents, scoped to this one private repository. No Issues write access is needed by the VM. The controller's separate authenticated account creates issues. Never put tokens, real repo names, user IDs, personal paths or config files into the public project.
- Run the fetch worker with an isolated privileged service account (typically root) and the apply worker as the existing unprivileged orchestration user. Root owns the command spool and both config files. Apply gets read-only spool access, no GitHub credentials and no shell/network execution capability from commands. Run each as a single non-overlapping oneshot service. Configure systemd sandboxing, egress restrictions and service permissions independently; do not make a privileged config or script writable by the apply user.
- Scope all mutations twice: explicit configured repository allowlist and current private, ticket-mode, write-enabled snapshot. Exact ticket detail key and blob SHA must still match and the snapshot must be fresh. The existing action store binds ID, target, type and value; manual assignments/comments create publication requests in the default PR lane or, only when separately configured and explicitly authorized, the audited direct Markdown metadata lane. Auto waits for predecessor feedback before selecting an agent; it does not dispatch code. Existing independent review and merge gates remain in force.
- Results contain only fixed status codes, the command's UUID and digest, limited counts, registered agent status and bounded ticket lookup metadata. No ticket body, comment text, PR title or credentials. Results are immutable; the worker only creates missing `responses/<uuid>.json` files in the exact private repository. Any conflicting existing content is left untouched, and counts are reported in service logs. Durable responses prevent replay after worker disk loss. Keep command issues and responses; do not rewrite/delete them. Bound intake/spools (500 recent issues/1000 local files); archive old local files administratively if necessary **after** confirming durable responses, not from the workers themselves.

## Commands

Create a private issue with exact title `Factory command <lowercase-uuid>` and **raw JSON** body (not a fenced block). Generate one fresh UUID per intent. ISO UTC creation and expiration timestamps, maximum lifetime 24 hours, issue creation within two minutes of the body creation timestamp. No extra fields or client-supplied actor metadata.

```json
{"version":1,"id":"11111111-2222-4333-8444-555555555555","createdAt":"2026-01-01T10:00:00Z","expiresAt":"2026-01-01T12:00:00Z","action":"status"}
```

- `status`: counts approved private boards, ready candidates and blocked candidates.
- `start`: additionally supply `repository`, `ticketId` (exact, as for `find-ticket`) and `agent` (`auto`, or an agent the ticket executor serves for that project). Looks the ticket up and hands it to the executor in one step. State `with-dispatcher` means the request was saved for the executor, not that a session exists yet; follow it with `action-status`. `agent-unavailable` lists the agents that can be used. Needs `executorJobs` in the apply config.
- `jobs`: no extra fields. One overview of the ticket executor's jobs in the approved projects, unfinished first, at most 25 (`moreJobs` counts the rest): repository, ticket ID, requested agent and the same `job` record as `action-status` with the latest session only. `dispatcherRunning` says whether the executor process is alive; when it is false the job states are the last saved ones.
- `find-ticket`: additionally supply `repository` (exact registered private owner/name) and `ticketId` (exact case-sensitive identifier, 1–80 letters/digits/dot/underscore/hyphen, no paths). Returns only repository, ID, safe column/assignee labels, verified detail key/blob SHA, board write flag and a current triage classification if available. The response omits titles, bodies, paths and recommendation text. A read-only private board may return a null key/blob pair. The ticket's file name without `.md` is also accepted as `ticketId`, here and in `start`, and tells two tickets with the same ID apart. Ambiguous IDs, stale snapshots and public or unregistered scope fail closed.
- `action-status`: additionally supply `actionId`, the prior assignment/comment command UUID. It returns a minimal current status and agent, if available. Once the ticket executor has taken the request it also returns `job`: state, for a paused or interrupted job a fixed reason (`waitReason`), the next automatic try (`retryAt`) and an agent with included usage left (`recommendedAgent`), whether it is active now, provider, provider session IDs (latest four), test and review outcome, pull request URL and whether it has a question for the owner. Messages, questions and findings are never included; read them in the dashboard, REST or MCP.
- `assign` / `comment`: additionally supply `repository` (exact registered owner/name), `detailKey` (64 lowercase hex), `blobSha` (40 lowercase hex), and `value` (agent ID, including auto, or a trimmed comment no longer than 4000 characters). Do not include tokens or credential-like text. Assignments of completed/closed tickets are rejected. For a project served by the ticket executor an assignment goes to the executor, like `start`.
- No arbitrary command, code, file path, draft creation, publication bypass, provider execution or merge operation is supported. When a command expires, create a new command only after verifying that the earlier one did not apply.

## Build and configuration

From this repository root (Node 20+), bundle the independent entry points:

```sh
node node_modules/esbuild/bin/esbuild src/orchestrator/controlBridge/controlBridgeFetchCli.ts src/orchestrator/controlBridge/controlBridgeApplyCli.ts --bundle --platform=node --format=cjs --target=node20 --outdir=out/control-bridge
```

Use absolute filesystem paths, resolved without symbolic links. Illustrative fetch config (root ownership, mode 0600; use the actual IDs/paths privately):

```json
{"repository":"example/private-control","repositoryId":10001,"defaultBranch":"main","actors":[{"id":10002,"login":"example-owner"}],"credentialFile":"/etc/factory-control/token","spoolDir":"/var/lib/factory-control/verified","resultDir":"/var/lib/factory-control/results","resultOwnerUid":1001,"spoolGid":1001}
```

Token: root-owned regular file mode 0600. Command directory: root-owned regular directory mode 0750, group accessible to apply user; files mode 0640 and configured group. Result directory: apply-owned regular directory mode 0750; files 0640. Both directories should have safe parent permissions. No symlinks, no untrusted writers, no shared directory.

Illustrative apply config (root ownership, apply-group-readable mode 0640):

```json
{"spoolDir":"/var/lib/factory-control/verified","resultDir":"/var/lib/factory-control/results","spoolOwnerUid":0,"actorIds":[10002],"repositories":["example/private-project"],"snapshotFile":"/var/lib/factory/portfolio.json","inboxRoot":"/var/lib/factory/inbox","publishQueue":"/var/lib/factory/publish","publishResults":"/var/lib/factory/publish-results","maxSnapshotAgeMinutes":60}
```

`executorJobs` is optional: the absolute path of the ticket executor's job directory (`jobsRoot`), readable by the apply user. Without it, assignments use the publication queue or Auto router and `start` is refused. The executor remains a separate service with its own capacity, locking, review and merge rules; the apply worker only records the request.

Point the action store and publication queue/results to the existing Factory locations, not to the mailbox directories. Optional `directLane` contains distinct absolute `queue` and root-owned `results` directories and exact registered `projects` (`name`, `repository`) already present in the apply allowlist. It enables only credential-free routing into the separate audited worker, never unverified GitHub writes. Issue batches are processed in authenticated creation order rather than random UUID order. Action status may report waiting-for-predecessor, direct-queued, committed or reconciled; these describe ticket metadata, not execution or approval. Use different ownership for apply and fetch. Keep all configs outside source control. The apply CLI refuses common GitHub credential environment variables; the service account must not have other GitHub credentials or access to the fetch token.

Run the fetch CLI as the spool owner, then the apply CLI as the result owner, then fetch again to publish results (or schedule each via independent sequential/non-overlapping service timers):

```sh
node out/control-bridge/controlBridgeFetchCli.js /etc/factory-control/fetch.json
node out/control-bridge/controlBridgeApplyCli.js /etc/factory-control/apply.json
node out/control-bridge/controlBridgeFetchCli.js /etc/factory-control/fetch.json
```

Only counters are logged by either CLI. A nonzero process exit means configuration, trust boundary, or API verification failed; per-command rejections/conflicts are counted. The CLI does not close issues or overwrite responses.

## Tests

```sh
node node_modules/esbuild/bin/esbuild src/orchestrator/controlBridge/controlBridgeTests.ts --bundle --platform=node --format=cjs --target=node20 --outfile=out/control-bridge/controlBridgeTests.js
node out/control-bridge/controlBridgeTests.js
```

Synthetic fixtures only, no external requests or real repository mutations.
