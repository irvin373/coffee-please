# ADR 002 · Authorize a guest order without a guest profile

**Accepted.** The QR link is permanent and can be forwarded. A guest supplies a pickup name only at checkout. Neither the QR nor the name identifies the order owner.

Use private per-order tokens for guest tracking and permitted cancellations. Tokens expire 24 hours after order creation. Refreshes and retries never extend access. Reserve Google sign-in for the host. Remove guest names after 24 hours. Keep anonymized order history for 90 days from order creation and anonymous aggregate statistics indefinitely. Never build guest profiles.

Accounts would improve recovery but add friction to a free home service. Name-based lookup would expose orders to guests with the same name. If the browser loses its token, the host handles the order; never offer name-based recovery.

See [authorization and retention](../data-model.md) for proposed controls.
