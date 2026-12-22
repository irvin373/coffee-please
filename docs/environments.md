# Environments · Keep previews away from real orders

Use **two data environments**. Each app has its own Vercel project. Both apps in a given environment use the same Supabase backend. These are planned resources; this document creates none.

| Data environment | App targets | Data and identity |
| --- | --- | --- |
| Development | Local development and both apps' Vercel previews | Separate development database, synthetic orders and test host |
| Production | Both apps' production deployments | Production database, real orders and approved host |

Preview is a deployment target, not a third database. No dedicated staging. A shared development database is cheaper to operate but previews can interfere: isolate test fixtures by run and never run destructive resets against a shared project.

## Configuration contract

| Scope | Values | Constraint |
| --- | --- | --- |
| Browser | Environment-specific public Supabase endpoint and publishable key, if needed | No privileged keys. Public values are not authorization. |
| Guest server | Guest origin, restricted database connection, order-token verification and issuance settings | No host credentials. Never log cookies or request bodies. |
| Admin server | Host origin, restricted database connection, authorized host identity | Verify the signed-in identity on every protected request. |
| Supabase / Google | Auth provider configuration, permitted callback URLs, cleanup schedule | Separate development and production callbacks. Do not accept arbitrary preview origins. |

Keep secrets in scoped provider settings or ignored local configuration. Never put live values in this public repository. Fail closed if origins, credentials or expected backend are missing or inconsistent. A preview must not fall back to production.

For E5, set `ADMIN_APP_ORIGIN` to the exact admin origin (no trailing slash), and provide the environment's Supabase URL and publishable key. Use the restricted admin database role and ensure the database's host authorization configuration matches `ADMIN_AUTHORIZED_HOST_EMAIL`. Use separate guest and admin hostnames outside local tests. Allowlist only the exact admin `/auth/callback` URLs in each Supabase project. Configuring real Google or Supabase projects is a separate step; the local OAuth fixture does not verify live consent or redirect settings.

## Readiness and recovery

Before provisioning, obtain explicit authorization for each destination and session. Verify account ownership, plan limits, permitted regions, backup and restore coverage, scheduled cleanup availability and spending limits. Do not assume a free plan covers the design.

Before release, test that preview orders appear only in the development queue and that a development session cannot read production. Check Google redirects, Realtime topic isolation, credential expiry, reconnect recovery, absence of scheduled order reads, cleanup and recovery using synthetic records. Review migrations against both the current and previous app versions.

Use additive schema changes before either app relies on them. If a release fails, close intake if needed, roll back the affected app to a compatible version, reconcile outstanding orders, then reopen. Never automatically restore or drop production data. Test a restore in isolation before relying on it.

For E7, follow the [order retention runbook](order-retention.md) for scheduler installation, overdue alerts, and the restore-before-access procedure.

For E8, set `COFFEE_PLEASE_DATA_ENV` to `development` on Preview and `production` on Production so deployed tiers fail closed on mismatch, and run the offline verification suite documented in the [release readiness runbook](release-readiness.md) (`pnpm verify:e8:env`, `pnpm verify:e8:rollback-restore`, `pnpm verify:e8:readiness`) before requesting hosted provisioning or release authorization.

Reference: [Vercel deployment environments](https://vercel.com/docs/deployments/environments).
