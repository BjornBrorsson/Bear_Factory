# Bear Factory

An open-source software-factory control panel built on Markdown-native **Agentic Kanban**. It brings registered project boards, repository activity, ticket requests, reported service capacity, known sessions and human decisions into one self-hostable dashboard. Agents and humans can share ordinary Markdown tickets instead of requiring a proprietary ticket database.

This is an early source distribution, not a fully autonomous hosted service. It defaults to planning and read-only monitoring, does not include provider subscriptions or credentials, and never needs access to an unrelated project. You remain responsible for provider terms, authorization, security and spending limits.

## Install and try the safe local mode

Prerequisites: Git, Node.js 20 or newer, and npm. For supported IDE integration, use a VS Code-compatible editor with version 1.80 or newer. The dashboard and CLI do not require an IDE.

```sh
npm ci
npm run compile
npm run build
npm test
node dist/cli.js help
node dist/cli.js dashboard --no-local-boards --port 8765
```

Open `http://127.0.0.1:8765` on the same machine. The listener is loopback-only. Without configured authenticated control, mutations are not exposed. The read-only overview still contains operational information; do not make this port directly accessible to a network.

For an existing Agentic Kanban workspace, run the built CLI from that workspace using its absolute path (replace `/path/to/bear-factory`):

```sh
cd /path/to/your-workspace
node /path/to/bear-factory/dist/cli.js plan --board Tickets --json
node /path/to/bear-factory/dist/cli.js dashboard --board Tickets --port 8765
```

`Tickets` is a folder containing Markdown files in columns such as `Backlog/Ready`, `Blocked`, `Ongoing`, `Assistance Required` and `Completed`. A ready task needs a suitable status, acceptance criteria and fulfilled dependencies. No provider is invoked by `plan`. Launch `start` separately from the same workspace to run the basic local daemon, `status --json` to inspect it and `stop` to shut it down. The standalone daemon starts without registered paid workers; the default CLI does not autonomously dispatch arbitrary work.

## What the repository contains

- **Headless CLI and dashboard:** TypeScript implementation in `src/orchestrator/cli` and `src/orchestrator/dashboard`. Use `src/orchestrator/scheduler` for readiness, bounds and policy; `src/orchestrator/review` for explicit verification gates.
- **Agentic Kanban integration:** the upstream parser, board/config model, editor UI and extension manifest are retained so the filesystem board format works end to end. Build the VSIX locally with `npm run package` if you want to test the bundled extension; it is not an officially published extension. The original independent Agentic Kanban extension may also be used against the same board files. The Factory dashboard does not require the extension to run.
- **Portfolio monitoring:** only specifically configured GitHub repos. `tickets` mode reads ticket Markdown through GitHub APIs and stores private detail caches; `repository` mode reads repository/PR metadata without traversing ticket trees. Metadata includes up to 100 open PRs per repo; an unavailable PR API is marked as such, rather than inventing data. The sync has a bounded snapshot size, and reuses a previous ticket blob only when the exact registered repo/path and Git SHA-1 bytes match. Changed or corrupted cache entries are fetched again.
- **Capacity and sessions:** schema-versioned inputs display provider quota windows, reset dates, usage and reported session metadata. Unknown is not zero. Quotas are informational; there are no bundled live quota collectors or credentials for every service, and they are not a spending authorization.
- **Supervised ticket control:** authenticated owner may create local drafts, comment or assign on explicitly writable ticket projects. By default a separate publisher creates one scoped Markdown ticket PR. An optional audited direct ticket lane commits only the exact authorized Markdown comment or assignee update on explicitly registered private boards; it does not change application code or merge a code PR. `Auto` is an explicit owner request; the conservative local router may choose a technical assignment or send ambiguity to a human decision. It does not launch a coding session.
- **Restricted review lane:** optional independently identified reviewer checks the single exact requested Markdown change, credentials screening, Git blob identity, merge state and exact-head merge gate. It cannot approve or merge arbitrary source code changes. The worker is intentionally limited to explicitly approved private ticket repositories and is off unless separately configured.

## Optional private integrations

The examples in `examples/` contain **synthetic identifiers and placeholder paths only**. Never populate them in this source checkout. Copy to a separately secured directory, replace placeholder values with your own, create the specified directories, and use filesystem ACLs or Linux permissions. Keep the read token scoped to only registered repos with necessary metadata, contents-read and pull-request-read rights; never commit a token. Credential files contain just your token (on Linux permissions no broader than `0600`). Rotate/revoke credentials if exposed.

### Read-only portfolio

Configure `portfolio.json.example`, then run:

```sh
node dist/cli.js sync-snapshot --config /path/to/private/portfolio.json --output /path/to/private/portfolio-snapshot.json
node dist/cli.js dashboard --no-local-boards --snapshot /path/to/private/portfolio-snapshot.json --capacity-snapshot /path/to/private/capacity.json --port 8765
```

Use an absolute credential path and provide a separate restricted credential file for each trust boundary. Run sync only as an approved unprivileged user. The private snapshot and adjacent `ticket-details` directory contain private project information, even though no source-code blobs are fetched. Do not share or commit either. Capacity input is optional; omit `--capacity-snapshot` until it exists. Periodic refresh is operator-managed (for example a bounded system timer); no timers or collectors install themselves.

### Authenticated owner and optional machine access

If remote access is required, set up a private reverse proxy/tunnel and identity gate yourself. The built-in control verifier requires a Cloudflare Access assertion with exact configured issuer, audience, owner email, issue time and origin (see `control.json.example`). It verifies the JWT at the application, not only at the edge. Restrict access to your owner identity with MFA and configure the proxy to send a loopback Host header. A remote tunnel by itself is not authentication. Restrict all read-only endpoints at the proxy, too. Never expose the daemon or dashboard directly. The optional machine-only API requires a separate audience and exact service-token Client ID (`machine-control.json.example`); it will not serve the UI and rejects browser origins. Do not reuse the owner audience or share service credentials.

On an intentionally configured deployment, pass `--control-config` and the separate private `--publish-queue` and `--publish-results` directories to `dashboard`. `--machine-control-config` is for a separate loopback listener with a distinct port. A missing `writeEnabled` setting is read-only. Repository-only projects always remain read-only. Never enable writes on a repo you do not own or control.

### Explicit ticket publishing and routing

Only after independently configuring an authorized private ticket repository, change `writeEnabled` to `true` in its portfolio and publisher entries. Keep publisher credentials separate from sync credentials and restricted to approved repositories. GitHub contents/pull-request write access is needed for the isolated ticket branch and PR; protected branches and normal GitHub review rules still apply. The private queue and results directories must be distinct. Do not relax branch protection to get a merge through.

```sh
node dist/cli.js route-auto --config /path/to/private/auto-router.json
node dist/cli.js publish-tickets --config /path/to/private/publisher.json
```

The routing pass is bounded, uses local policy and optional reported quota/triage evidence, and creates a scoped assignment request, not a session or coding task. Review the dashboard decisions and request status. The publisher processes explicit requests only; a locally queued request does not mean a PR exists or is merged.

For operators who explicitly authorize a direct metadata lane, `--direct-ticket-lane /path/to/private/direct-lane.json` registers credential-free routing (`queue`, `results`, and `projects` with exact generic `name`/`repository` entries). This lane must be separate from ordinary ticket PR queues, result stores and command mailboxes. The same optional `directLane` configuration can be supplied to `route-auto`, job intake and private bridge apply. `commit-ticket-actions --config /path/to/private/direct-worker.json` requires a separately protected worker configuration containing only authorized private projects, exact numeric repository ID/default branch, ticket-root scope, scoped credential file and pinned audited workflow inventory (`path` and Git SHA-1). The worker validates the exact Markdown-only tree transformation, uses non-force ref updates, persists protected intent/receipt proof and fails closed on unexpected branch/workflow changes. Keep receipt directories root-owned and non-writable by runners. Never bypass branch protection; use the ordinary PR lane if a direct commit is not explicitly permitted. A metadata commit or operator reconciliation is not code-dispatch or review approval. Earlier feedback waits for its own commit before Auto selection; a protected reconciliation receipt records a carried-forward metadata action without authorizing execution.

### Optional independent ticket-only reviewer (experimental, Linux/systemd)

The included implementation requires Linux/systemd, a privileged setup/operator, an isolated **unprivileged** `factory-*` reviewer account with `/var/lib/<account>` home, an already authenticated official Devin CLI at `/var/lib/<account>/.local/bin/devin`, and a root-owned review-input directory `/var/lib/factory-review-input` owned by the reviewer group and not group/world writable. It probes the provider model catalog and only accepts a supported `swe-2-1-low`, `swe-2-1-medium` or `swe-2-1-high` model explicitly reported Free at runtime. Compatibility is not guaranteed across CLI versions. The runner is time-, CPU- and memory-bounded with isolated temporary workspace and systemd restrictions; verify its effective sandbox, provider egress and filesystem permissions yourself. Do not log credentials or submit confidential ticket contents to a service without authorization.

The example reviewer config has `enabled: false`. If you decide to enable it, first run the synthetic `pilot-ticket-review` separately with your private reviewer configuration, confirm an independent session and inspect service policy and provider quota. Then the optional `review-ticket-prs --config /path/to/private/reviewer.json` processes a bounded number of exact ticket-only publication receipts. Like all supported model calls, the provider may change its fees or rate limits; do not assume "Free" means unlimited, or expand the credentials or automatic merge scope. There is no automatic production-deployment or arbitrary code-merge pipeline in this distribution. Human look-and-feel, product decisions, risky actions and external approvals stay with the owner.

### Optional private command bridge

The bridge is a durable owner command mailbox in a separately registered **private** GitHub repository. It verifies the immutable repository ID and actor ID/login, authenticates the unchanged issue with both REST and GraphQL, and limits operation to known status/find-ticket/action-status/assign/comment requests. It does not expose a public HTTP endpoint, run shell commands, post to unrelated repositories, launch agents or bypass the existing review gate. Fetch and apply are isolated privileged/unprivileged services with distinct directory ownership; apply has no GitHub credentials. Responses are immutable minimal metadata, not ticket bodies or credentials. See [`controlBridge/README.md`](src/orchestrator/controlBridge/README.md) for precise schema, replay, permissions and safe deployment requirements. `examples/control-bridge-{fetch,apply}.json.example` use deliberately synthetic identifiers. After building, the entry points are `dist/controlBridgeFetchCli.js` and `dist/controlBridgeApplyCli.js`. Run live only with authorization, private config, service isolation and restricted token scope.

### Optional revision-bound execution intake and code candidate (experimental)

The execution intake uses authenticated, independently merged **assignment ticket** publication evidence, current private writable project state, the current verified ticket blob and explicit incomplete technical acceptance criteria. Conflicts, human-only gates, secrets, stale evidence, or unsupported providers are deferred rather than dispatched. The local queue contains immutable private execution specifications (including ticket content), not shell commands, a spending authorization or a launched session. The current lane supports the local Devin CLI only with a verified Free model entitlement. Intake itself does not call an AI provider.

```sh
node dist/cli.js intake-jobs --config /path/to/private/job-intake.json
node dist/cli.js dashboard --no-local-boards --snapshot /path/to/private/portfolio-snapshot.json --jobs /path/to/private/jobs --code-results /path/to/private/code-results --port 8765
```

The optional job UI projects bounded metadata: queued, deferred, blocked, candidate-ready, draft-published and tests-verified outcomes, not source Markdown, diffs, tokens or raw model output. A draft can await tests, and tests verified is not a merge. It does not mean a worker ran merely because a job was queued. Keep the entire dashboard behind a secure access boundary; job specifications and candidate evidence must not be shared publicly. Supply separate, protected, distinct directories for jobs, results, review receipts and private evidence; the evidence directory must be root-only on Linux. Never expose the evidence directory to the dashboard. Use `examples/job-intake.json.example` and `examples/code-candidates.json.example` as placeholder-only templates.

The disabled-by-default candidate worker additionally requires a private non-archived explicitly registered repo (canonical full name and numeric ID), explicit `codeCandidatesEnabled` and write authorization, a revision-bound queued job and verified assignment receipt. It checks the current default branch SHA and exact tracked Git path/blob without cloning or executing the repository. Only one explicitly backticked safe existing source file in the objective/criteria is eligible. That bounded UTF-8 LF source is shared with the authorized isolated Free-model runner; do not enable this if your data-handling policy disallows it. It validates one tracked-file unified diff against exact original bytes without Git and asks a separate identified independent model reviewer. Unsupported files, protected paths, conflicting revisions and uncertain receipts fail closed. It does **not** execute project code, run project tests, create code PRs, push changes or merge code. A candidate-ready result only indicates a bounded proposal and independent candidate review, not functional correctness, release readiness or deployment.

The candidate worker requires the Linux/systemd setup above, protected coordinator directories, and a live official CLI that reports the exact allowed model Free. Provider pricing, availability and rate limits may change. The example uses `enabled: false`; do not enable it without an explicitly authorized test environment and proof of effective sandboxing and credential isolation. `pilot-code-candidate --config ...` invokes a live, bounded synthetic model session and review, so it is not part of offline tests. `code-candidates --config ...` processes real approved jobs only when configured and enabled; candidate evidence stays private. The candidate worker itself does not launch arbitrary code or merge. Separate opt-in workers can publish an exact independently reviewed candidate as a private draft PR, verify actual exact-head CI evidence, and conditionally merge only if an explicit independently configured project merge policy and branch protection permit it. The optional merge lane must remain disabled unless you explicitly authorize it; review and test evidence never authorizes production deployment.

### Ticket executor (experimental, Linux)

`execute-tickets --config /path/to/private/executor.json` turns a ticket assignment into real agent work. It starts a session with Codex, Claude Code, Antigravity, the local Devin CLI or Devin Cloud, runs the project's checks on a clean checkout, has a separate session review the change, opens a pull request and, where the project allows it, merges. Start from [`examples/executor.json.example`](examples/executor.json.example). `--once` runs a single pass; without it the command keeps running and suits a service manager.

- **What starts a job:** an owner assignment to a connected agent made after `acceptAssignmentsAfter`, a start request from the optional REST and MCP service, or a ready ticket in a project with `autoStart`. Auto requests are taken when the Auto router has decided on something other than `devin-cli`, or when `claimUnroutedAuto` is set. `devin-cli` assignments stay with the older lane.
- **One job per ticket:** a lock and a durable record per ticket survive restarts. A failed or blocked ticket starts again only after a new assignment. A failed job, or one that its agent reported as blocked, then continues from the work it has, with a fresh set of attempts and the comments written on the ticket since it stopped, as long as its workspace exists (two weeks). A session that was cut off, by its time limit, a lost cloud connection or a killed process, is resumed in the same workspace and does not count as an attempt, up to three times in a row. When an `auto` ticket changes agent, the next local agent takes over the files that no commit has yet. Processes that a session or a check left running are ended with it.
- **Usage:** a session starts only when a fresh capacity reading shows included usage below `maxUsedPercent`. Otherwise the job pauses and names another approved agent if one has usage left. The reading before the session is stored, and the first reading after it is added once the snapshot refreshes. If one reading fails, the last live one still counts until it is older than `capacityMaxAgeMinutes`. API keys are not passed to the CLIs, and Codex is held to its ChatGPT login: Codex itself logs out an API-key login when that setting is on, so sign in with ChatGPT first.
- **Several accounts:** two providers can use the same CLI with different accounts, for example a Devin Pro and a Devin Max plan. Providers with the same `capacityName` share one allowance and never run at the same time. `maxLocalSessions` limits the agent processes on the machine (2 by default).
- **Devin Cloud:** a cloud session works on its own clone. The executor gives it a branch, takes over what it pushes there and then runs the same checks and review as for a local session. The branch reaches GitHub before that review, so any workflow that runs on every push also runs for it. If the job fails but the session still pushes its work, the next cloud job for the ticket starts from it. Give the provider only to projects whose repository that Devin account can reach.
- **Isolation:** agents and checks run under the accounts in the configuration and get plain files, without repository credentials or Git metadata. When the executor runs as root, every agent needs its own `uid` and `gid`. The local Devin CLI and Antigravity also need `confine` then: bubblewrap leaves only the workspace, `/tmp` and the listed state directories writable, and makes the workspace read-only during a review.
- **Temporary files:** agents may put whole toolchains in `/tmp`. Where that is a RAM disk, give the service one on disk, for example `BindPaths=/var/lib/factory-executor/tmp:/tmp` in its systemd unit (create the directory with mode `1777`).
- **Ticket board:** the executor updates the job's own ticket and drops an agent's edits to existing tickets. New `.md` tickets with unused IDs are kept and reviewed; in a project with `autoStart` such a change always stops at the pull request.
- **Owner decisions:** tickets about production, spending or credentials ask before any work starts. Visual and product work stops at a tested pull request. A comment on the ticket in the dashboard answers a question and continues the job.
- **Merging:** `merge: "auto"` needs an approved review of the exact commit and passing `verify` commands or GitHub `requiredChecks`. `merge: "owner"` always stops at the pull request. A CI-only project sets `requiredChecks` and no `verify`. Required checks are read as check runs or, for a personal access token, which GitHub does not let read those, from GitHub Actions (needs `Actions: read`). If neither can be read, the pull request goes to the owner. Changes under `.github` are refused unless `allowWorkflowChanges` is set, and public repositories need `allowPublicRepository`.

Pass the job directory to the dashboard with `--ticket-executions /path/to/private/executor/jobs`. It then shows each job with its session IDs, messages, questions, tests, review and pull request, and serves the same data at `/api/executions`. A session counts as active only while it has given a sign of life in the last three minutes.

The optional [read-only REST and MCP service](remote-api/README.md) offers the same jobs to an assistant as `factory_jobs`. Set `executionSnapshotFile` in the executor and point the service's `jobs` source at that file. With `start` configured there and `startRequests` in the executor, the assistant can also start an existing ticket through `factory_start` or the REST route.

### Scope suggestions and visual review

The read-only `plan-scopes --config /path/to/private/scope-planner.json` worker inventories a bounded set of safe, tracked existing source files at the exact registered private revision and uses separate eligible Free planning/review sessions. It can suggest one existing source file for a current unassigned Ready ticket; it does not assign that ticket or modify code. Expose only its separate protected root-owned metadata directory with `--scope-plans /path/to/private/scope-results`. The dashboard discards suggestions whose ticket identity/revision/blob is no longer current. Review and explicitly update a ticket's scope before it enters the code candidate lane.

Optional `publish-code-drafts`, `verify-code-tests` and `merge-code-prs` CLI workers are **separate, operator-enabled lanes**, not automatic steps of the dashboard. Each accepts its own private `--config`, pinned project scope/workflow and policy, separate credential file and protected evidence/result directories. Use `--code-publications` and `--code-tests` with distinct directories to display verified receipts; the dashboard never serves raw candidate source or diffs. The merge lane requires explicit `mergeCodeEnabled` and `automaticCodeMergeEnabled` flags plus verified exact-head evidence; no blanket merge permission is supplied by the examples.

The optional visual-review lane uses `collect-review-evidence` to collect only explicitly referenced bounded, revision-pinned private PNG/JPEG/WebP evidence. Keep its evidence store private and separate from any source checkout. `--review-evidence /path/to/private/review-evidence.json` configures the authenticated ticket detail drawer, not a public image endpoint. Review questions are owner-authenticated, blob-bound, explicit messages and do not approve, reject, assign, change status or merge. `publish-review-questions --config /path/to/private/review-questions.json` uses each registered project's existing Markdown MessageBoard recipient folders; set the optional project `ownerRecipient` to a safe configured recipient slug (default `owner`). Verify that both recipient folders and permissions are appropriate before enabling the publisher. Reply messages are display-only text and never executable instructions. No evidence files or messages are bundled.

## Development and safety

```sh
npm run compile  # type-check
npm test         # offline/synthetic tests, no live provider sessions or repository writes
npm run build    # generate dist/ locally
```

The source distribution retains generic integration suites, including the portfolio, access checks, ticket publication/merge mocks, conservative Auto router, private bridge, direct metadata/reconciliation, protected review attachments and questions, safe scope proposals, immutable job/candidate validators, draft publication/CI and gated merge verification mocks. Upstream example-board-dependent tests and project-specific demonstrations were excluded so this repo contains no project tickets. Tests use synthetic fixtures and produce ignored scratch/build outputs. Optional message-board interoperability checks only run when you explicitly configure `BOARD_CLAIM_SCRIPT` and Python. Do not copy real project boards, user identity data, deployment IDs, tokens, private config, provider session content or generated runtime snapshots into a public repository.

This is a tool for trustworthy, resource-aware orchestration, not a security guarantee. Start read-only, scope every permission, use separate service accounts, set explicit usage limits and keep a human-controlled stop path. Before enabling new integrations review the provider's current rules, data handling and cost. Independently validate every PR, don't accept an agent's self-reported success as evidence, and keep production deployment credentials outside the runner.

## License and provenance

Bear Factory is a standalone source distribution derived from Agentic Kanban (Folders & Markdown), retaining its MIT-licensed source, filesystem ticket contract and copyright attribution. The initial source snapshot includes the headless Factory modules, without deployment-specific history or data. See `LICENSE` for the upstream copyright and permission notice.
