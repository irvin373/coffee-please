# Release readiness runbook (E8)

Run these offline checks before requesting authorization to provision, deploy, or cut over Coffee Please. They verify environment isolation, smoke boundaries, a complete two-drink E1–E7 synthetic journey, failed-release rollback, and isolated `pg_dump`/`pg_restore` recovery without touching hosted providers or real credentials.

**Release remains separately authorized.** Local disposable checks do not provision Supabase, Google OAuth, or Vercel, and do not verify hosted backup retention or live OAuth consent screens.

## Quick path

1. Build and run the full workspace baseline:
   ```bash
   pnpm check && pnpm verify:secrets:canary && pnpm test:e2e
   ```
2. Verify fail-closed preview/production environment rules and secret redaction:
   ```bash
   pnpm verify:e8:env
   ```
3. Rehearse failed-release rollback and isolated `pg_dump`/`pg_restore` restore-before-access (requires local Docker socket and cached `public.ecr.aws/supabase/postgres:17.11.0.004`, `--pull=never`):
   ```bash
   pnpm verify:e8:rollback-restore
   ```
4. Prove two-environment preview isolation, smoke checks, and the customized two-drink E1–E7 synthetic journey (requires cached `public.ecr.aws/supabase/postgres:17.11.0.004` and `public.ecr.aws/supabase/realtime:v2.143.4`, `--pull=never`):
   ```bash
   pnpm verify:e8:readiness
   ```

## Local verification matrix

| Gate | Command | What it proves |
| --- | --- | --- |
| Environment contract | `pnpm verify:e8:env` | Enforces `VERCEL_ENV` ↔ `COFFEE_PLEASE_DATA_ENV` binding (`preview` → `development`, `production` → `production`), HTTPS non-loopback origins, `COFFEE_PLEASE_MENU_PREVIEW=1` rejection in deployed tiers, least-privilege DB roles, `pg` URI query-param and pooler `<role>.<projectRef>` guards, publishable-key rejection of `sb_secret_*`/`service_role`, and zero canary leakage across 45 checks. |
| Operator env check | `node scripts/verify-e8-env.mjs --from-env --target=preview` (or `production`) | Validates a candidate Guest + Admin environment variable set without printing secret values. |
| Rollback & restore | `pnpm verify:e8:rollback-restore` | Proves closed-intake HTTP-only reconciliation across additive E3–E7 migrations and full pre-E7 `pg_dump`/`pg_restore` → apply E7 migration → `cleanup_order_retention()` loop to `{0,0}` → `order-retention-status.sql` zero backlog → reporting parity → `pg_cron` succeeded run before opening intake. |
| Smoke, isolation & two-drink journey | `pnpm verify:e8:readiness` | Boots simultaneous disposable Development/Preview and Production stacks plus a misconfigured Preview probe; proves smoke headers/401/403/OAuth `/auth/callback`, zero preview orders in Production, cross-env cookie/session/Realtime rejection, and a customized two-drink E1–E7 journey with live alerts, zero idle polling, outage recovery, 24h expiry cutoff, and anonymous `/informes` metrics. |
| Browser secret isolation | `pnpm verify:secrets:canary` | Rebuilds both apps with synthetic canary server secrets and verifies zero leakage into `.next/static`. |

## Failed-release rollback procedure

1. Close new order intake (`accepting_orders = false`) via the Admin panel so new checkouts fail closed with `SERVICE_CLOSED`.
2. Roll back the affected Vercel app (`apps/guest` or `apps/admin`) to the previous compatible release. Keep additive PostgreSQL migrations (`20261221000001`–`20261221000003`) in place; never automatically restore or drop production data.
3. Reconcile all active `received` and `preparing` drinks in the host queue (`ready` or `cancelled`) until zero active items remain stranded.
4. Reopen intake (`accepting_orders = true`) and verify a smoke check and test order before resuming normal service.

For database snapshot restores, follow the restore-before-access procedure in [order-retention.md](order-retention.md) so expired pickup names and 90-day details are purged before opening app access.

## Separately authorized hosted release checklist

Local E8 checks do **not** cover the items below; obtain explicit human authorization for each destination, credential, and operation before running them:

- [ ] Provision isolated Development and Production Supabase projects and Vercel projects (`docs/environments.md`) with `COFFEE_PLEASE_DATA_ENV` set to `development` (Preview) and `production` (Production).
- [ ] Configure separate Guest and Admin HTTPS hostnames and allowlist only exact `${ADMIN_APP_ORIGIN}/auth/callback` URLs in Google OAuth and Supabase Auth.
- [ ] Verify least-privilege database roles (`coffee_guest_app`, `coffee_admin_app`), distinct `GUEST_ORDER_TOKEN_SECRET` and ES256 `REALTIME_SIGNING_PRIVATE_KEY_JWK` keys per environment, and `host_authorization_config` matching `ADMIN_AUTHORIZED_HOST_EMAIL`.
- [ ] Install and monitor `pg_cron` retention (`supabase/ops/install-order-retention.sql`, `supabase/ops/order-retention-status.sql`) and verify hosted backup retention and isolated restore procedures.
- [ ] Obtain explicit release authorization before pushing, merging, or deploying to production.
