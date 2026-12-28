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
- **Supervised ticket control:** authenticated owner may create local drafts, comment or assign on explicitly writable ticket projects. A separate publisher creates one scoped Markdown ticket PR, never directly changes the default branch. `Auto` is an explicit owner request; the conservative local router may choose a technical assignment or send ambiguity to a human decision. It does not launch a coding session.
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

The optional job UI projects bounded metadata: queued, deferred, blocked and candidate-ready outcomes, not source Markdown, diffs, tokens or raw model output. It does not mean a worker ran merely because a job was queued. Keep the entire dashboard behind a secure access boundary; job specifications and candidate evidence must not be shared publicly. Supply separate, protected, distinct directories for jobs, results, review receipts and private evidence; the evidence directory must be root-only on Linux. Never expose the evidence directory to the dashboard. Use `examples/job-intake.json.example` and `examples/code-candidates.json.example` as placeholder-only templates.

The disabled-by-default candidate worker additionally requires a private non-archived explicitly registered repo (canonical full name and numeric ID), explicit `codeCandidatesEnabled` and write authorization, a revision-bound queued job and verified assignment receipt. It checks the current default branch SHA and exact tracked Git path/blob without cloning or executing the repository. Only one explicitly backticked safe existing source file in the objective/criteria is eligible. That bounded UTF-8 LF source is shared with the authorized isolated Free-model runner; do not enable this if your data-handling policy disallows it. It validates one tracked-file unified diff against exact original bytes without Git and asks a separate identified independent model reviewer. Unsupported files, protected paths, conflicting revisions and uncertain receipts fail closed. It does **not** execute project code, run project tests, create code PRs, push changes or merge code. A candidate-ready result only indicates a bounded proposal and independent candidate review, not functional correctness, release readiness or deployment.

The candidate worker requires the Linux/systemd setup above, protected coordinator directories, and a live official CLI that reports the exact allowed model Free. Provider pricing, availability and rate limits may change. The example uses `enabled: false`; do not enable it without an explicitly authorized test environment and proof of effective sandboxing and credential isolation. `pilot-code-candidate --config ...` invokes a live, bounded synthetic model session and review, so it is not part of offline tests. `code-candidates --config ...` processes real approved jobs only when configured and enabled; candidate evidence stays private. No automatic arbitrary-code launch or merge workflow is provided.

## Development and safety

```sh
npm run compile  # type-check
npm test         # offline/synthetic tests, no live provider sessions or repository writes
npm run build    # generate dist/ locally
```

The source distribution retains generic integration suites, including the portfolio, access checks, ticket publication/merge mocks, conservative Auto router, private bridge and immutable job/candidate validators. Upstream example-board-dependent tests and project-specific demonstrations were excluded so this repo contains no project tickets. Tests use synthetic fixtures and produce ignored scratch/build outputs. Optional message-board interoperability checks only run when you explicitly configure `BOARD_CLAIM_SCRIPT` and Python. Do not copy real project boards, user identity data, deployment IDs, tokens, private config, provider session content or generated runtime snapshots into a public repository.

This is a tool for trustworthy, resource-aware orchestration, not a security guarantee. Start read-only, scope every permission, use separate service accounts, set explicit usage limits and keep a human-controlled stop path. Before enabling new integrations review the provider's current rules, data handling and cost. Independently validate every PR, don't accept an agent's self-reported success as evidence, and keep production deployment credentials outside the runner.

## License and provenance

Bear Factory is a standalone source distribution derived from Agentic Kanban (Folders & Markdown), retaining its MIT-licensed source, filesystem ticket contract and copyright attribution. The initial source snapshot includes the headless Factory modules, without deployment-specific history or data. See `LICENSE` for the upstream copyright and permission notice.
