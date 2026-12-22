# Coffee Please

Mobile-first guest ordering and host queue monorepo (`apps/guest`, `apps/admin`) with shared packages (`packages/domain`, `packages/ui`, `packages/server`) and PostgreSQL migrations (`supabase/migrations`).

## Local workspace commands

- `pnpm install` — install workspace dependencies
- `pnpm build:guest` / `pnpm build:admin` — build each Next.js app independently
- `pnpm typecheck` — run TypeScript checks across all packages and apps
- `pnpm test` — run Vitest, React Testing Library, and disposable PGlite integration suites (including E3 migrations, permissions, private access, retries, expiry, and state rules; PGlite serializes transactions)
- `pnpm --filter @coffee-please/server... build && node --conditions=react-server scripts/verify-e3-postgres.mjs` — verify E3 against separate PostgreSQL connections and lock contention. Requires a local Docker socket and a cached `postgres:17-alpine` image (no pull); the script starts a fresh loopback-only container with synthetic data and removes it on exit.
- `pnpm test:e2e` — run Playwright browser checks across built guest and admin apps (workspace shells and E2 guest menu, keyboard, swipe, reduced-motion, independent local cart, and 320/390px layout acceptance)
- `pnpm build && node scripts/verify-e4-checkout.mjs` — run the E4 browser/HTTP checks against a fresh PostgreSQL 17 database using the cached Docker image. Checks checkout rejection, response-loss retry, private refresh, and cancellation with synthetic data; no shared database is used.
- `pnpm build && node scripts/verify-e5-host.mjs` — run the E5 host browser check against disposable PostgreSQL and a synthetic local OAuth provider. Checks wrong-host denial, intake, availability, per-drink actions, cancellation conflict, authorized anonymous reporting, and sign-out. Does not contact Google or Supabase.
- `pnpm build && node scripts/verify-e6-live-pickup.mjs` — run the E6 multi-context live pickup checks against cached local PostgreSQL 17 and Supabase Realtime images (`--pull=never`) with a disposable ES256 signing key and synthetic local OAuth provider. Checks private broadcast delivery, deduplicated alerts, idle zero-polling, denied joins/publishes, outage recovery, and held connections across revocation and expiry. Does not contact Google or Supabase.
- `node scripts/verify-e7-postgres.mjs` — prove the 24-hour label and 90-day history boundaries, weighted anonymous totals, and cleanup rollback/replay in disposable PostgreSQL.
- `node scripts/verify-e7-scheduler.mjs` — exercise the retention schedule, failure monitoring and retry using the cached Supabase PostgreSQL image. See the [retention runbook](docs/order-retention.md) before installing a schedule in any other environment.
- `pnpm verify:boundaries` — check architectural import and env boundaries
- `pnpm verify:fanout` — verify shared package changes schedule both apps' check sets in Turborepo
- `pnpm verify:secrets` — verify no server-only markers or secret values appear in `.next/static` browser output and shared UI CSS utilities are emitted
- `pnpm verify:secrets:canary` — rebuild both apps directly with synthetic canary server secrets in process env and verify zero leakage into `.next/static`
- `pnpm check` — run all static, unit, component, database integration, build, fan-out, and secret-isolation checks

See [docs/README.md](docs/README.md) and [docs/epics.md](docs/epics.md) for the architecture and Phase 4 delivery roadmap.
