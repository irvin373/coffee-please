# Supabase production migration permissions

Branch: `codex/supabase-hosted-migrations`. Delivery: local reviewable commit, then authorized database migration. Runner: Docker-hosted E6 verification.

## Specs

- S1: “implement the ownership fix” without removing the existing application owner or weakening row-level security.
- S2: “test all three migrations in separate transactions with hosted Realtime restrictions”.
- S3: “deploy to the São Paulo project only if the security checks pass.” Target: `nglauusewswtfujfcuvu`.

## Tasks

- T1 · S1–S2 · inline (one coupled permission change) · complete · commit `46d5cab` · Risk: item 2 (database roles and RLS).
- T2 · S3 · inline · complete · production applied commit `46d5cab`; history and security post-checks passed.

## Log

- L1: Please implement the ownership fix, test all three migrations in separate transactions with hosted Realtime restrictions, and deploy to the São Paulo project only if the security checks pass.
- L2: RED: the hosted-permissions harness reproduced the ownership error and confirmed that managed Realtime rejects ALTER TABLE. GREEN: all three migrations committed separately as non-superuser postgres. RLS blocked both direct and function-mediated client sends; the hosted-style and original E6 browser flows passed. Build and serial uncached test suite passed; the initial concurrent suite timed out in one test.
- L3: Independent verification reproduced the baseline failure and confirmed cleanup of temporary schema CREATE, preservation of pre-existing CREATE, and the function execution boundaries. Actual hosted WebSocket authorization is a separate smoke check; it was not exercised.
- L4: São Paulo dry run lists the three expected migrations and no seeds or separate role files.
- L5: Native review of `46d5cab` approved and was acknowledged. Its non-blocking test advisory was checked against a disposable fixture with a permissive INSERT policy; the restrictive policy still denied both direct and function-mediated publishing, and the browser suite passed.
- L6: Applied migrations `20261221000001`–`20261221000003` to `nglauusewswtfujfcuvu`. Read-back matched all versions. Verified forced application-table RLS, restricted ownership, removed temporary CREATE, isolated runtime roles, installed restrictive Realtime policies, and denied guest retention execution. No app deployment or hosted WebSocket smoke check was performed.
