# Data model · Proposed PostgreSQL contract

One order has one or more items. A recipe may appear several times in one order with different choices. A guest name is a temporary pickup label, never an identity.

## Records

| Record | Key and important fields | Invariant |
| --- | --- | --- |
| service | singleton key, accepting_orders, revision | Start closed; closing blocks new submissions, not existing orders. |
| drinks | recipe_key PK, available | One row per [menu entry](stack.md). Unknown keys are rejected. |
| orders | id UUID PK, created_at, revision, submission_digest UNIQUE | Server timestamps in UTC. No name or token in public responses. |
| pickup_names | order_id PK/FK → orders, name, expires_at | Expiry is exactly creation + 24 hours, never extended by edits. |
| order_access | order_id PK/FK → orders, token_digest UNIQUE, expires_at, revoked_at | Store only a verifier, not the bearer token. |
| order_items | id UUID PK, order_id FK, recipe_key FK, sweetness, ice, extra_shot, status, started_at, ready_at, cancelled_at | One row per drink. Check allowed options and timestamps. |
| daily_orders | day PK, fulfilled_order_count | Count each completed order with at least one ready drink once, by completion day. |
| daily_metrics | day, recipe_key, customization bucket, served_count, duration_sum, timed_count | Unique by reporting dimensions. No names, tokens, order identifiers or precise pickup times. |

Index active items by status and order, name and access records by expiry, and orders by creation time. Store timestamps in UTC. Both apps display orders and group reports by the host’s local timezone (`America/La_Paz`), not the viewing device’s timezone. Use local midnight for daily boundaries, not for retention deadlines.

## Allowed changes

| From | To | Actor |
| --- | --- | --- |
| New | Recibido | Atomic checkout only |
| Recibido | En preparación | Host |
| Recibido | Cancelado | Host or holder of that order's token |
| En preparación | Listo or Cancelado | Host |

Listo and Cancelado are terminal. No other transitions are allowed. Derive progress from non-cancelled items: all cancelled means cancelled; all remaining items ready means complete. Otherwise show the ready count and individual states.

- **Checkout:** validate a nonempty cart and trimmed name. Serialize against service and availability changes by reading the service row and selected drinks in stable key order under transaction locks. Either insert the entire order or none of it. A retry after an uncertain response must reuse a private, browser-bound submission key; the same payload returns the existing order, a changed payload conflicts. Never recover access by public ID.
- **Update:** verify actor and expected item state in the same transaction. If preparation and guest cancellation race, one succeeds and the other gets the current state. Increment the order revision and record the corresponding timestamp once. Notify only after commit.

## Access and retention

Public reads expose only the menu and availability projection. Deny direct guest access to private tables. Use least-privileged database roles, explicit grants and row-level security. Verify a Google-authenticated host against the configured owner identity, not just the presence of a login. Keep privileged credentials server-only; a bypass role cannot rely on row policies as its only guard.

Issue a separate cryptographically random bearer token per order. Use a host-only Secure, HttpOnly, SameSite cookie; keep tokens out of URLs, client storage, telemetry and logs. Check request origin on writes. Reject expired, revoked and wrong-order tokens without disclosing another order. Mark private responses non-cacheable.

**Confirmed:** remove names after 24 hours. Enforce expiry on reads, schedule physical deletion, monitor overdue rows and retry failed cleanup. Do not copy names to alerts, logs or metrics. On restore, purge expired rows before opening access. Verify backup retention separately; deletion from live records does not imply immediate erasure from backups.

**Confirmed:** guest order tokens expire exactly 24 hours after order creation. At or after that deadline, reject guest reads, cancellations and private order subscriptions and credential renewals even if cleanup is delayed. End live access at expiry. Refreshes and retries never extend the deadline. The host can still finish an active drink by order reference.

**Confirmed:** keep anonymized order history for 90 days from order creation. Exclude names, access tokens and submission identifiers from history from the start. At the 90-day boundary, remove individual order and item details, including cancellations. Retain only anonymous aggregate statistics indefinitely.

Count each ready item once, excluding cancellations. Average preparation time is the sum of ready minus started durations divided by timed items, not an average of daily averages. Count distinct fulfilled orders separately from drinks. Make aggregation idempotent and verify totals before deleting source rows.

The host’s **Ver informes** screen accepts an inclusive date range of up to 90 days. The screen requests `GET /api/admin/reporting?from=YYYY-MM-DD&through=YYYY-MM-DD` through the authenticated admin app. Older ranges still return archived totals, while individual history is available only for the most recent 90 days. History shows the local day, drink, customization and status, not customer labels or order identifiers. Drink totals use the ready day; fulfilled orders use the day their last item became terminal, provided at least one drink was ready. A missing average means no timed drinks.

References: [Supabase row security](https://supabase.com/docs/guides/database/postgres/row-level-security), [backups](https://supabase.com/docs/guides/platform/backups), [OWASP session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
