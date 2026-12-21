# ADR 001 · Separate deployments, shared workspace

**Accepted.** The guest needs a playful mobile ordering surface. The host needs an operational queue. Both must agree on drink options, status meanings and the Sunday Café design.

Use independently deployed Next.js apps in one pnpm workspace with Turborepo. Share domain rules and UI, not sessions. Keep documentation alongside the code.

A single app would simplify deployments but couple the release of both interfaces. Separate repositories would make synchronized recipe changes harder. Test both consumers on shared changes and support version skew across deployments.

See [application boundaries](../architecture.md).
