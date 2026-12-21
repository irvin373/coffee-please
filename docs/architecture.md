# Architecture · One order, independent drinks

**Approved:** keep the two apps independently deployable. Let PostgreSQL decide whether an order or state change is valid. Neither a UI button nor a live event is proof of permission.

## Boundaries

| Planned path | Owns | Must not own |
| --- | --- | --- |
| `apps/guest` | Menu, cart, checkout, tracking, guest-only server endpoints | Host session or queue access |
| `apps/admin` | Google sign-in, service controls, queue, history and reporting | Guest token issuance |
| `packages/domain` | Stable recipes, validation, transition definitions, shared types | Browser state or database credentials |
| `packages/ui` | Spanish controls, design tokens, SVG cups, accessible status patterns | Persistence and permissions |
| `packages/server` | Server-only identity checks and narrow database operations | Client exports or shared response caches |
| `supabase` | Migrations, constraints, policies, transactions, cleanup and test fixtures | Live secrets or guest exports |

Apps import packages, never each other. Keep cart contents local until checkout. Both servers call the same [database contract](data-model.md); no separate always-on API service is proposed.

## From scan to pickup

1. **Browse.** The QR opens the guest URL. Read public recipes, service state and drink availability only. Closed service still allows browsing; unavailable drinks remain visible as **No disponible**.
2. **Review.** Customize each drink separately, including duplicates. Review the cart, then enter one name. Only send recipe keys, customization values, name and a submission identifier. Never accept client-provided status or ownership.
3. **Submit.** The guest server validates the request and calls one atomic create operation. Recheck all availability inside that operation. On conflict, preserve the cart, identify affected drinks and require a new confirmation. Never silently drop a line.
4. **Track.** Return an order reference and set its private access cookie. The guest server verifies both on every read or cancellation. Refresh restores the order in that browser. An order reference or a matching name alone grants nothing.

In E4 the browser first prepares an attempt. Its public attempt reference selects a path-scoped cookie; the server-generated submission secret stays in that cookie. The checkout screen freezes the submitted payload after an uncertain response. An explicit retry sends the same attempt and payload, so a committed order can be recovered without creating another. A definitive availability rejection leaves the cart editable and requires a new confirmation. The tracking URL contains an order reference only, and the guest can refresh manually; live subscriptions are E6.
5. **Prepare.** The host signs in with Google. Verify the session and the single authorized host identity for every operation. Show new orders with visual and optional audible alerts while open. Change one item at a time.
6. **Collect.** When the latte is ready and the Cold Brew is still being made, announce only the latte. Do not wait for the entire order. A cancellation never counts as a pickup.

## Updates and failures

**Confirmed:** both apps use Supabase Realtime for live updates. Next.js handles authorized reads and HTTP writes. PostgreSQL remains authoritative. Neither browsers nor servers periodically query for changes. See [ADR 005](decisions/005-realtime.md).

**Delivery flow**

1. Database triggers broadcast small change signals for committed availability, order and item changes. Separate menu availability, the private host queue and private per-order topics. Publish only a refresh hint, never a row, name, credential or full queue.
2. Subscribe before fetching an authorized snapshot. If a signal arrives during the fetch, refresh once more after it completes. Coalesce bursts, ignore older revisions and deduplicate foreground alerts by order or item transition. Do not announce historical items on first load.
3. On disconnect, show stale status and reconnect with backoff. On successful rejoin or return to the foreground, reconcile from a fresh snapshot. Offer manual refresh during outages. A missed signal can leave the screen stale until reconciliation. Never switch to a public order feed or timed polling.
4. Check permissions on every HTTP read and mutation, independently of channel membership. Close channels on sign-out or expiry. Enforce the [guest deadline](data-model.md) even when a connection stays open.

A failed mutation leaves the last confirmed state visible. Reconcile conflicts before retrying. When offline, preserve unsent edits but do not queue orders for automatic submission later. Apply request limits to the permanent public entry point: the QR is not proof of presence.
