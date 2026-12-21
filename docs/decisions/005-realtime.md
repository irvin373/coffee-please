# ADR 005 · Supabase Realtime without polling

**Accepted:** replace [ADR 004](004-live-delivery.md) with Supabase Realtime for both guest and host updates. Keep HTTP for commands and authorized snapshots. Do not schedule change-detection reads in either app or on the server.

The owner wants to avoid polling. SSE could also be event-driven, but it would need a separate event source and a relay. Database-originated [Broadcast](https://supabase.com/docs/guides/realtime/broadcast) can signal changes directly. The tradeoff is managing subscription permissions and reconciling missed events.

## Proposed authorization design

- Keep availability separate from order data. Permit only the verified host to receive queue signals. Deny browser publishing. Apply private Broadcast policies on Realtime messages, not just on application tables.
- Validate the private order cookie in Next.js before granting a short-lived, receive-only subscription credential scoped to the authorized order topic. Do not expose the cookie value, a privileged key or an unrestricted queue credential. Validate the credential mechanism in development before release.
- [Realtime authorization](https://supabase.com/docs/guides/realtime/authorization) caches access decisions. Cap credential expiry at the original 24-hour order deadline. Deny renewal and stop publishing to expired or revoked order topics. Never rely on a client closing its channel to protect private data.
- Verify isolation with two guests and the host, including a connection held across expiry. If a private join fails, keep the authorized HTTP view with manual refresh. See [recovery behavior](../architecture.md).
