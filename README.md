# Coffee Please

Mobile-first guest ordering and host queue monorepo (`apps/guest`, `apps/admin`) with shared packages (`packages/domain`, `packages/ui`, `packages/server`) and PostgreSQL migrations (`supabase/migrations`).

## Local workspace commands

- `pnpm install` — install workspace dependencies
- `pnpm build:guest` / `pnpm build:admin` — build each Next.js app independently
- `pnpm typecheck` — run TypeScript checks across all packages and apps
- `pnpm test` — run Vitest, React Testing Library, and isolated disposable local PostgreSQL (`@electric-sql/pglite`) integration suites across all packages and apps (covering E3 migrations, non-bypass roles/grants/RLS, host authorization, private guest capability token isolation, idempotent retries, 24-hour UTC expiry boundaries, and race-safe state transitions with synthetic data)
- `pnpm test:e2e` — run Playwright browser checks across built guest and admin apps (workspace shells and E2 guest menu, keyboard, swipe, reduced-motion, independent local cart, and 320/390px layout acceptance)
- `pnpm verify:boundaries` — check architectural import and env boundaries
- `pnpm verify:fanout` — verify shared package changes schedule both apps' check sets in Turborepo
- `pnpm verify:secrets` — verify no server-only markers or secret values appear in `.next/static` browser output and shared UI CSS utilities are emitted
- `pnpm verify:secrets:canary` — rebuild both apps directly with synthetic canary server secrets in process env and verify zero leakage into `.next/static`
- `pnpm check` — run all static, unit, component, database integration, build, fan-out, and secret-isolation checks

See [docs/README.md](docs/README.md) and [docs/epics.md](docs/epics.md) for the architecture and Phase 4 delivery roadmap.
