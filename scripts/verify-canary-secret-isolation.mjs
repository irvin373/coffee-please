import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const canaryEnv = {
  ...process.env,
  GUEST_APP_ORIGIN: "http://127.0.0.1:3000",
  GUEST_DATABASE_URL: "postgres://canary-guest-db-secret-9911@localhost/dev",
  GUEST_ORDER_TOKEN_SECRET: "canary-guest-token-secret-8822",
  ADMIN_APP_ORIGIN: "http://127.0.0.1:3001",
  ADMIN_DATABASE_URL: "postgres://canary-admin-db-secret-7733@localhost/dev",
  ADMIN_AUTHORIZED_HOST_EMAIL: "canary-host-6644@example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "canary-service-role-secret-5500",
  REALTIME_SIGNING_PRIVATE_KEY_JWK: "canary-realtime-signing-jwk-secret-4400",
};

// Build workspace packages once, then invoke each app's next build directly (outside Turbo strict env stripping)
// so Next.js genuinely receives the canary server-only env vars in its build process environment.
execFileSync("pnpm", ["turbo", "run", "build", "--filter=./packages/*"], {
  cwd: rootDir,
  env: canaryEnv,
  stdio: "inherit",
});

for (const appFilter of ["@coffee-please/guest", "@coffee-please/admin"]) {
  execFileSync("pnpm", ["--filter", appFilter, "build"], {
    cwd: rootDir,
    env: canaryEnv,
    stdio: "inherit",
  });
}

execFileSync("node", ["scripts/verify-no-browser-secrets.mjs"], {
  cwd: rootDir,
  env: canaryEnv,
  stdio: "inherit",
});
