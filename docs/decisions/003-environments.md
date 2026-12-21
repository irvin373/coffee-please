# ADR 003 · Two data environments, no staging database

**Accepted.** Production statistics must reflect real drinks, not tests. Both Next.js apps target Vercel with Supabase as the backend.

Use separate development and production databases. Route local work and preview deployments to development. Do not introduce dedicated staging for the MVP.

One shared database makes isolation fragile. A third database would give cleaner release rehearsals but adds administration. Revisit staging if shared previews repeatedly invalidate release tests.

See [environment checks](../environments.md).
