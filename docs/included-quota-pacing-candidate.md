# Included quota pacing (inactive candidate)

This pure advisory policy is separate from dashboard Capacity display, legacy
currency estimates, and the disabled provider protocol adapters. It does not
read provider accounts, start sessions, create reservations or authorize spend.
All results have `dispatchable: false`.

A private trusted coordinator would supply exact opaque provider/account/model
bucket binding, the verified full set of applicable actual percentage windows,
fresh provider-reported reset timestamps and usage, conservative measured
upper-bound requests for a bounded work class (at least three samples within
seven days), and an externally atomic lease observation bound to those exact
evidence timestamps and reset windows. The lease must be observed after or at
both the quota observation and the measurement. Domain-separated SHA-256
digests bind the canonical consumed snapshot and measurement values (window
ID order is immaterial); a same-timestamp mutation is rejected against an
already held lease. These hashes are identity checks only, not signatures or
proof of authenticity: the trusted external coordinator must attest and
persist the lease and evidence immutably. A zero-overage/included entitlement,
owner authorization and no paid fallback proof are mandatory. The module
cannot independently attest those facts or protect against an opaque provider
turn overrunning its estimate; no executor is wired.

Each required weekly, daily or short window is checked independently. The
hard planning ceiling is at most 95% including current usage, other active
reservations, requested upper-bound usage and explicit uncertainty/review
reserves. A fresh reset must exceed the bounded job runtime plus reset guard;
unknown or crossed resets never roll forward locally. Failed/ambiguous
provider sessions would require external terminal hold and reconciliation;
this pure policy does not retry, settle or release reservations. Unsupported
credit-based/monthly services and free unmetered local models are intentionally
outside this percentage policy.

Weekly pacing is advisory: from a bounded initial burst to a configurable
90–95% weekly target, linearly by elapsed reported window fraction. Ahead of
pace returns `defer-for-pace` while keeping the hard arithmetic result distinct.
Hard guard/review reserves and availability can make the achievable usage
lower; do not override safety to hit a utilization target. If there is no
eligible work, return `no-work` rather than manufacture spend.

Synthetic tests use fixed clocks, scoped opaque fixtures and no provider calls.
The full private coordinator/collector, shared cross-process reservation
authority, actual provider model entitlement and terminal usage reconciliation,
measurement quality validation and end-to-end admission remain prerequisites
for any future integration.
