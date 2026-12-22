# E7 · Privacy and reporting
Objective: Implement and verify E7 locally from merged E6 `7f878d2`. No hosted/provider mutations, real credentials, network downloads, publishing, or E8.
Branch: `feat/e7-privacy-reporting` · Strategy: `ask-on-risk` · Forecast: ~950 authored lines · Runners: Vitest, Playwright, disposable PostgreSQL and Realtime.

## Specs

- **S1 · Name retention:** “remove names after 24 hours. Enforce expiry on reads, schedule physical deletion, monitor overdue rows and retry failed cleanup. Do not copy names to alerts, logs or metrics. On restore, purge expired rows before opening access. Verify backup retention separately; deletion from live records does not imply immediate erasure from backups.”
- **S2 · Guest access:** “guest order tokens expire exactly 24 hours after order creation. At or after that deadline, reject guest reads, cancellations and private order subscriptions and credential renewals even if cleanup is delayed. End live access at expiry. Refreshes and retries never extend the deadline. The host can still finish an active drink by order reference.” Prove the active-channel and delayed-cleanup boundaries in `docs/epics.md`.
- **S3 · Anonymous history:** “keep anonymized order history for 90 days from order creation. Exclude names, access tokens and submission identifiers from history from the start. At the 90-day boundary, remove individual order and item details, including cancellations. Retain only anonymous aggregate statistics indefinitely.”
- **S4 · Metrics:** “Count each ready item once, excluding cancellations. Average preparation time is the sum of ready minus started durations divided by timed items, not an average of daily averages. Count distinct fulfilled orders separately from drinks. Make aggregation idempotent and verify totals before deleting source rows.” Group reports in `America/La_Paz` per `docs/data-model.md`; authorized host only, per `docs/architecture.md`.

## Tasks

- **T1** · S1, S3–S4 · inline: SQL retention and shared reporting contract, PostgreSQL boundary and replay tests · local checks passed; native review declined · `68c89ce` · Risk: items 1, 2, 4 (deletion, database grants, atomic rollup).
- **T2** · S3–S4 · inline: server and admin reporting against T1 · local checks passed; native assessment next · Risk: item 2 (host authorization).
- **T3** · S1 · inline: opt-in scheduler and recovery runbook against T1 · local check passed; independent check pending · Risk: items 1, 5 (retention and scheduler).
- **T4** · S1–S4 · inline: verify E7 against disposable PostgreSQL, Realtime and browser; independent verification · in progress · Risk: item 2 (private-channel boundary if code changes needed).

## Log

- **L1:** User: “continue with next phase E7”
- **L2:** User: “sure proceed” — permits `gpt-6-luna` at high effort for the required explorer, not remote operations or a general routing override.
- **L3:** Read-only explorer mapped storage, reporting, and proof seams. Tasks depend on one shared SQL contract or runtime fixture; no independent writer launch. Retain only archived aggregate deltas, combine with unpurged sources in one snapshot, and move old rows into aggregates and delete details in one transaction. Hide aged detail from history even if the physical cleanup has not run. No schedule installation against a hosted database.
- **L4:** T1 RED: disposable PostgreSQL lacked `read_host_reporting`. GREEN: `node scripts/verify-e7-postgres.mjs`; server suite 22/22. Independent verifier mapped and provided probes but could not seed required access rows; parent corrected the scratch fixture and observed rollback equality, helper grants, consistent repeatable-read and fresh reports, concurrent host completion/replay, and range/auth cases. Revert the T1 migration and its harness before applying cleanup; no source rows can be recovered by code rollback after a production purge. No cleanup was run on non-disposable data.
- **L5:** User: “declined” — exact candidate-scoped START confirmed `declined_this_candidate` on `68c89ce`; future reviews remain enabled. No review performed.
- **L6:** T2 route/UI REDs missing module, then focused GREEN. Admin suite initially 38/38; added four independent-derived regressions for ranges, deny-before-query, DB report authorization, and generic HTTP errors. Server and admin typechecks and production build pass. `node scripts/verify-e5-host.mjs`: one browser test passed with authorized reporting, excluded cancellation, and denied wrong/signed-out callers. Independent T2 probes 6/6. Rollback: revert the app route/UI and server report adapter; the earlier SQL remains callable only through its gated role.
