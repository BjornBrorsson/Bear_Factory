# Budget advisory example

A dependency-free Node.js example that recommends an eligible provider or returns a paused status. It is intentionally **advisory only**: it cannot start a job, access accounts, change settings, make provider requests, or grant dispatch authority.

## Run the offline examples

From this directory, with a modern Node.js version (tested with Node 24):

```sh
node --test budget-advisory.test.mjs
```

The tests use synthetic fixtures only. No account, API key, network access, or installed agent CLI is required.

## Data contract

`recommendBudget(inputText, approvedText)` accepts two compact JSON strings in the exact representation produced by `JSON.stringify`. The first contains normalized quota and policy evidence, the second is a separately configured approved lane/account/model/plan/surface/source and expected quota-window allowlist. It validates strict DTO shapes and expects complete provider/model windows, fresh quota observations and short-lived explicit no-extra-cost policy evidence. It subtracts reservation estimates from available headroom and refuses unresolved prior attempts. Standard free local SWE and included cloud usage are evaluated as separate lanes.

Both inputs must be produced from independently authenticated and authorized sources outside this example. The example does not validate provider response provenance, enforce provider billing settings, acquire leases, or prove that a subscription or model is free. The normalized model labels and pricing in the tests are illustrative, not assertions about current vendor offerings. Missing or contradictory evidence yields a paused result. Recommendations are not instructions or permission to launch work.
