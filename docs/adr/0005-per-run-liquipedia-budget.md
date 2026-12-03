# 5. A request budget per sync run instead of a lock

## Context

Liquipedia allows at most one API request per 2 seconds. The client waits out that gap, but only within one Workers isolate. The cron fires every minute whether or not the previous run finished, so a run that took longer than a minute could overlap the next one in another isolate and together they would exceed the limit. A distributed lock in KV would need a write every minute, about 1,440 a day, over the free tier's 1,000.

## Decision

Bound every run instead. `syncOnce` starts a budgeted Liquipedia run: at most 8 requests, and none started more than 30 seconds after the run began. A run fetches at most 50 changed pages (one contents request) and 40 missing teams (one template expansion). Work the budget can't cover is deferred, not dropped: those pages keep their old revision ids in KV, so the next run's `planSync` picks them up. Every step commits what it got, so a slow Liquipedia still makes progress run by run: pages commit as soon as their contents arrive, an unchanged icon file keeps its stored URL, and icons still pending are looked up in a later run (a file Liquipedia doesn't have is cleared rather than retried every minute). Teams commit once their template expands; if the logo lookup is cut off they keep null logos rather than being expanded again every run.

## Consequences

- Two cron runs can't overlap on Liquipedia: the last request of one starts at least 30 seconds before the next begins.
- When Liquipedia is very slow, updates arrive over several runs instead of one late run, and team logos looked up in a cut-off run stay empty.
- A 429 from Liquipedia, or a request that hits the 10-second timeout, pauses every Liquipedia request, across isolates, through a `liquipedia-backoff:v1` KV key: 2 minutes, doubling on each 429 or timeout within an hour of the last pause, up to an hour, and, for a 429, never shorter than its `Retry-After`. The run still commits mrvl results and resolves instead of failing the cron. Added after 2 December 2026, when Liquipedia answered most cron runs from Cloudflare's network with 429 at about one request a minute and the cron retried every minute regardless. On 3 December, after the first pause shipped, one request after a pause timed out instead, so timeouts join the same strike count. The KV write happens only on a 429 or a timeout, so it stays well inside the free tier. The pause is best effort: KV reads can lag by up to a minute and runs that overlap can each send one request before they see it; a later 429 never shortens a saved pause. A 429 or timeout discards that run's Liquipedia changes, even ones fetched earlier in the run (only a spent budget keeps partial progress), and before any snapshot exists the run fails instead of saving an empty one.
- Runs started by page loaders when KV is empty (first deploy, or after a schema bump) are still deduplicated only per isolate, so several isolates can rebuild at once. Each is budgeted, but together they can exceed the rate for that minute.
