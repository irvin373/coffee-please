# ADR 004 · Use SSE for live order updates

**Superseded by [ADR 005](005-realtime.md).** Historical decision: SSE replaced the earlier Supabase Realtime proposal for both apps. Keep Supabase PostgreSQL and Google sign-in through Supabase Auth. No second live transport is required.

The guest needs order progress and availability; the host needs queue updates. These are server-to-browser notifications. Commands remain authenticated or order-authorized HTTP requests, so neither app needs a bidirectional socket.

**Rejected alternative:** start with periodic, scoped PostgreSQL reads inside each active stream. SSE delivers changes but does not detect them. This shifts polling off the browser, not off the database. Update latency depends on the read interval and load scales with connected views. Measure latency, database reads and function usage before choosing an interval. Revisit the source if this becomes expensive.

Vercel streaming functions have finite lifetimes. Treat stream replacement as routine: reconnect and reconcile an authorized snapshot rather than relying on a durable event log. Verify expiry, disconnect cleanup, missed transitions and duplicate alert suppression before release. See the [delivery flow](../architecture.md).

References: [MDN EventSource and reconnect behavior](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events) and [Vercel streaming functions](https://vercel.com/docs/functions/streaming-functions).
