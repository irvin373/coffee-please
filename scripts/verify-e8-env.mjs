// Offline E8 environment-tier, preview-isolation, and secret-redaction verifier.
// No network calls, hosted providers, or live credentials.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";

const scriptPath = fileURLToPath(import.meta.url);
const rootDir = path.resolve(path.dirname(scriptPath), "..");
const serverDistEntry = path.join(rootDir, "packages", "server", "dist", "index.js");

const hasReactServerCondition = process.execArgv.some(
  (arg, index) =>
    arg === "--conditions=react-server" ||
    (arg === "--conditions" && process.execArgv[index + 1] === "react-server"),
);

if (!hasReactServerCondition) {
  if (!existsSync(serverDistEntry)) {
    execFileSync("pnpm", ["--filter", "@coffee-please/server", "build"], {
      cwd: rootDir,
      stdio: "inherit",
    });
  }
  const child = spawnSync(
    process.execPath,
    ["--conditions=react-server", scriptPath, ...process.argv.slice(2)],
    {
      cwd: rootDir,
      env: process.env,
      stdio: "inherit",
    },
  );
  process.exit(child.status ?? 1);
}

const {
  getBoundaryStatus,
  readAdminServerConfig,
  readGuestServerConfig,
  readPublicBrowserConfig,
  validateEnvironmentIsolation,
  validateReleaseEnvironment,
} = await import(pathToFileURL(serverDistEntry).href);

function parseCliArgs(argv) {
  let fromEnv = false;
  let target = null;
  let targetSpecified = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from-env") {
      fromEnv = true;
    } else if (arg.startsWith("--target=")) {
      targetSpecified = true;
      target = arg.slice("--target=".length).trim();
      if (target.length === 0) {
        console.error(
          "E8 environment verification FAILED: --target requires a non-empty value (preview or production).",
        );
        process.exit(1);
      }
    } else if (arg === "--target") {
      targetSpecified = true;
      const nextArg = argv[i + 1];
      if (
        typeof nextArg !== "string" ||
        nextArg.trim().length === 0 ||
        nextArg.startsWith("-")
      ) {
        console.error(
          "E8 environment verification FAILED: --target requires a value (preview or production).",
        );
        process.exit(1);
      }
      target = nextArg.trim();
      i += 1;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  if (targetSpecified && !fromEnv) {
    console.error(
      "E8 environment verification FAILED: --target is only valid together with --from-env.",
    );
    process.exit(1);
  }

  return { fromEnv, target };
}

function extractScopedEnv(env, prefix, specificKeys) {
  const sharedKeys = [
    "VERCEL_ENV",
    "COFFEE_PLEASE_DATA_ENV",
    "COFFEE_PLEASE_MENU_PREVIEW",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    "REALTIME_SIGNING_PRIVATE_KEY_JWK",
    "SUPABASE_SERVICE_ROLE_KEY",
  ];
  const out = {};
  for (const key of sharedKeys) {
    const prefixed = env[`${prefix}_${key}`];
    out[key] = prefixed !== undefined ? prefixed : env[key];
  }
  for (const key of specificKeys) {
    out[key] = env[key];
  }
  return out;
}

function runFromEnvMode(explicitTarget) {
  const resolvedTarget = explicitTarget ?? process.env.VERCEL_ENV?.trim() ?? "";
  if (resolvedTarget !== "preview" && resolvedTarget !== "production") {
    console.error(
      "E8 environment verification FAILED: --from-env requires --target=preview|production (or VERCEL_ENV=preview|production).",
    );
    process.exit(1);
  }

  const guestEnv = extractScopedEnv(process.env, "GUEST", [
    "GUEST_APP_ORIGIN",
    "GUEST_DATABASE_URL",
    "GUEST_ORDER_TOKEN_SECRET",
  ]);
  const adminEnv = extractScopedEnv(process.env, "ADMIN", [
    "ADMIN_APP_ORIGIN",
    "ADMIN_DATABASE_URL",
    "ADMIN_AUTHORIZED_HOST_EMAIL",
    "ADMIN_AUTH_CALLBACK_URL",
  ]);

  const result = validateReleaseEnvironment({
    target: resolvedTarget,
    guestEnv,
    adminEnv,
  });

  if (!result.ok) {
    console.error(
      `E8 environment verification FAILED for target=${resolvedTarget} (${result.issues.length} issue(s)):`,
    );
    for (const issue of result.issues) {
      console.error(`  - [${issue.code}] (${issue.keys.join(", ")}): ${issue.message}`);
    }
    process.exit(1);
  }

  console.log(
    `E8 environment verification passed for target=${result.target} (dataEnvironment=${result.dataEnvironment}).`,
  );
}

function generateEs256PrivateJwk(kid) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return JSON.stringify({
    ...privateKey.export({ format: "jwk" }),
    alg: "ES256",
    kid,
  });
}

function encodeUnsignedJwtPayload(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.synthetic_sig`;
}

function runOfflineVerificationMatrix() {
  const canaries = {
    previewGuestDbPw: "canary_e8_preview_guest_db_pw_101",
    previewAdminDbPw: "canary_e8_preview_admin_db_pw_102",
    previewOrderSecret: "canary_e8_preview_order_token_secret_103",
    prodGuestDbPw: "canary_e8_prod_guest_db_pw_201",
    prodAdminDbPw: "canary_e8_prod_admin_db_pw_202",
    prodOrderSecret: "canary_e8_prod_order_token_secret_203",
    secretSupabaseKey: "sb_secret_canary_e8_do_not_expose_301",
    serviceRoleJwtSecret: "canary_e8_jwt_claim_marker_302",
  };

  const previewRealtimeJwk = generateEs256PrivateJwk("e8-preview-rt-1");
  const prodRealtimeJwk = generateEs256PrivateJwk("e8-prod-rt-1");
  const mismatchedRealtimeJwk = generateEs256PrivateJwk("e8-mismatch-rt-2");

  const preview = {
    guestEnv: {
      VERCEL_ENV: "preview",
      COFFEE_PLEASE_DATA_ENV: "development",
      GUEST_APP_ORIGIN: "https://preview-carta.coffeeplease.test",
      GUEST_DATABASE_URL: `postgresql://coffee_guest_app.devproj111:${canaries.previewGuestDbPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      GUEST_ORDER_TOKEN_SECRET: canaries.previewOrderSecret,
      NEXT_PUBLIC_SUPABASE_URL: "https://devproj111.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_e8_dev_111",
      REALTIME_SIGNING_PRIVATE_KEY_JWK: previewRealtimeJwk,
    },
    adminEnv: {
      VERCEL_ENV: "preview",
      COFFEE_PLEASE_DATA_ENV: "development",
      ADMIN_APP_ORIGIN: "https://preview-barra.coffeeplease.test",
      ADMIN_DATABASE_URL: `postgresql://coffee_admin_app.devproj111:${canaries.previewAdminDbPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      ADMIN_AUTHORIZED_HOST_EMAIL: "test-host-dev@coffeeplease.test",
      NEXT_PUBLIC_SUPABASE_URL: "https://devproj111.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_e8_dev_111",
      REALTIME_SIGNING_PRIVATE_KEY_JWK: previewRealtimeJwk,
    },
  };

  const production = {
    guestEnv: {
      VERCEL_ENV: "production",
      COFFEE_PLEASE_DATA_ENV: "production",
      GUEST_APP_ORIGIN: "https://carta.coffeeplease.test",
      GUEST_DATABASE_URL: `postgresql://coffee_guest_app.prodproj999:${canaries.prodGuestDbPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      GUEST_ORDER_TOKEN_SECRET: canaries.prodOrderSecret,
      NEXT_PUBLIC_SUPABASE_URL: "https://prodproj999.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_e8_prod_999",
      REALTIME_SIGNING_PRIVATE_KEY_JWK: prodRealtimeJwk,
    },
    adminEnv: {
      VERCEL_ENV: "production",
      COFFEE_PLEASE_DATA_ENV: "production",
      ADMIN_APP_ORIGIN: "https://barra.coffeeplease.test",
      ADMIN_DATABASE_URL: `postgresql://coffee_admin_app.prodproj999:${canaries.prodAdminDbPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      ADMIN_AUTHORIZED_HOST_EMAIL: "approved-host-prod@coffeeplease.test",
      NEXT_PUBLIC_SUPABASE_URL: "https://prodproj999.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_e8_prod_999",
      REALTIME_SIGNING_PRIVATE_KEY_JWK: prodRealtimeJwk,
    },
  };

  const diagnosticsSink = [];
  let checksExecuted = 0;

  function recordDiagnostic(value) {
    diagnosticsSink.push(typeof value === "string" ? value : JSON.stringify(value));
  }

  function assertThrowsClosed(label, fn) {
    checksExecuted += 1;
    let caught = null;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error, `Expected fail-closed throw for: ${label}`);
    recordDiagnostic(caught.message);
    recordDiagnostic(inspect(caught));
  }

  function assertReleaseFails(label, input, expectedCodeFragment) {
    checksExecuted += 1;
    const result = validateReleaseEnvironment(input);
    assert.equal(result.ok, false, `Expected validateReleaseEnvironment to fail for: ${label}`);
    recordDiagnostic(result.issues);
    if (expectedCodeFragment) {
      assert.ok(
        result.issues.some((issue) => issue.code.includes(expectedCodeFragment)),
        `Expected issue matching ${expectedCodeFragment} for ${label}, received: ${result.issues.map((i) => i.code).join(", ")}`,
      );
    }
  }

  function assertIsolationFails(label, input, expectedCodeFragment) {
    checksExecuted += 1;
    const result = validateEnvironmentIsolation(input);
    assert.equal(result.ok, false, `Expected validateEnvironmentIsolation to fail for: ${label}`);
    recordDiagnostic(result.issues);
    if (expectedCodeFragment) {
      assert.ok(
        result.issues.some((issue) => issue.code.includes(expectedCodeFragment)),
        `Expected isolation issue matching ${expectedCodeFragment} for ${label}, received: ${result.issues.map((i) => i.code).join(", ")}`,
      );
    }
  }

  // 1. Valid synthetic preview and production pairs pass individually and under cross-tier isolation
  const validPreview = validateReleaseEnvironment({ target: "preview", ...preview });
  assert.equal(validPreview.ok, true, "Valid synthetic preview pair must pass");
  assert.equal(
    validPreview.adminAuthCallbackUrl,
    "https://preview-barra.coffeeplease.test/auth/callback",
  );
  checksExecuted += 1;

  const validProd = validateReleaseEnvironment({ target: "production", ...production });
  assert.equal(validProd.ok, true, "Valid synthetic production pair must pass");
  assert.equal(
    validProd.adminAuthCallbackUrl,
    "https://barra.coffeeplease.test/auth/callback",
  );
  checksExecuted += 1;

  const validIsolation = validateEnvironmentIsolation({ preview, production });
  assert.equal(validIsolation.ok, true, "Isolated preview and production pairs must pass");
  checksExecuted += 1;

  // 2. Preview falling back to production data env or third staging env must fail closed
  assertThrowsClosed("preview guest targeting COFFEE_PLEASE_DATA_ENV=production", () =>
    readGuestServerConfig({ ...preview.guestEnv, COFFEE_PLEASE_DATA_ENV: "production" }),
  );
  assertThrowsClosed("preview admin missing COFFEE_PLEASE_DATA_ENV", () =>
    readAdminServerConfig({ ...preview.adminEnv, COFFEE_PLEASE_DATA_ENV: "" }),
  );
  assertThrowsClosed("staging COFFEE_PLEASE_DATA_ENV forbidden", () =>
    readGuestServerConfig({ ...preview.guestEnv, COFFEE_PLEASE_DATA_ENV: "staging" }),
  );
  assertReleaseFails(
    "preview release pair falling back to production data env",
    {
      target: "preview",
      guestEnv: { ...preview.guestEnv, COFFEE_PLEASE_DATA_ENV: "production" },
      adminEnv: { ...preview.adminEnv, COFFEE_PLEASE_DATA_ENV: "production" },
    },
    "PREVIEW_TARGETS_PRODUCTION",
  );
  assertReleaseFails(
    "production release pair targeting development data env",
    {
      target: "production",
      guestEnv: { ...production.guestEnv, COFFEE_PLEASE_DATA_ENV: "development" },
      adminEnv: { ...production.adminEnv, COFFEE_PLEASE_DATA_ENV: "development" },
    },
    "PRODUCTION_TARGETS_DEVELOPMENT",
  );

  // 3. Loopback origins and COFFEE_PLEASE_MENU_PREVIEW=1 forbidden in preview/production
  for (const loopbackOrigin of [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://[::1]:3000",
    "https://localhost:3000",
  ]) {
    assertThrowsClosed(`loopback origin ${loopbackOrigin} in VERCEL_ENV=preview`, () =>
      readGuestServerConfig({ ...preview.guestEnv, GUEST_APP_ORIGIN: loopbackOrigin }),
    );
  }
  assertReleaseFails(
    "COFFEE_PLEASE_MENU_PREVIEW=1 in VERCEL_ENV=preview (guest)",
    {
      target: "preview",
      guestEnv: { ...preview.guestEnv, COFFEE_PLEASE_MENU_PREVIEW: "1" },
      adminEnv: preview.adminEnv,
    },
    "MENU_PREVIEW_FORBIDDEN_IN_DEPLOYED_TIER",
  );
  assertReleaseFails(
    "COFFEE_PLEASE_MENU_PREVIEW=1 in VERCEL_ENV=preview (admin)",
    {
      target: "preview",
      guestEnv: preview.guestEnv,
      adminEnv: { ...preview.adminEnv, COFFEE_PLEASE_MENU_PREVIEW: "1" },
    },
    "MENU_PREVIEW_FORBIDDEN_IN_DEPLOYED_TIER",
  );
  assertThrowsClosed("COFFEE_PLEASE_MENU_PREVIEW=1 in readGuestServerConfig", () =>
    readGuestServerConfig({ ...preview.guestEnv, COFFEE_PLEASE_MENU_PREVIEW: "1" }),
  );
  assertThrowsClosed("COFFEE_PLEASE_MENU_PREVIEW=1 in readAdminServerConfig", () =>
    readAdminServerConfig({ ...preview.adminEnv, COFFEE_PLEASE_MENU_PREVIEW: "1" }),
  );
  assertThrowsClosed("COFFEE_PLEASE_MENU_PREVIEW=1 in readPublicBrowserConfig", () =>
    readPublicBrowserConfig({ ...preview.guestEnv, COFFEE_PLEASE_MENU_PREVIEW: "1" }),
  );
  assertThrowsClosed("database URL query user override", () =>
    readGuestServerConfig({
      ...preview.guestEnv,
      GUEST_DATABASE_URL: `${preview.guestEnv.GUEST_DATABASE_URL}?user=postgres.devproj111`,
    }),
  );
  assertThrowsClosed("database URL query host override", () =>
    readAdminServerConfig({
      ...preview.adminEnv,
      ADMIN_DATABASE_URL: `postgresql://coffee_admin_app:${canaries.previewAdminDbPw}@db.devproj111.supabase.co:5432/postgres?host=db.prodproj999.supabase.co`,
    }),
  );
  assertThrowsClosed("unscoped Supabase pooler username without project ref", () =>
    readGuestServerConfig({
      ...preview.guestEnv,
      GUEST_DATABASE_URL: `postgresql://coffee_guest_app:${canaries.previewGuestDbPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
    }),
  );

  // 4. Shared guest and admin hostname must fail closed
  assertReleaseFails(
    "shared guest and admin hostname",
    {
      target: "preview",
      guestEnv: preview.guestEnv,
      adminEnv: { ...preview.adminEnv, ADMIN_APP_ORIGIN: preview.guestEnv.GUEST_APP_ORIGIN },
    },
    "SHARED_GUEST_ADMIN_HOSTNAME_FORBIDDEN",
  );

  // 5. Privileged keys in NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must fail closed
  for (const badPublishableKey of [
    canaries.secretSupabaseKey,
    encodeUnsignedJwtPayload({
      role: "service_role",
      marker: canaries.serviceRoleJwtSecret,
    }),
    encodeUnsignedJwtPayload({ role: "supabase_admin" }),
    encodeUnsignedJwtPayload({ role: "postgres" }),
  ]) {
    assertThrowsClosed("privileged publishable key in readPublicBrowserConfig", () =>
      readPublicBrowserConfig({
        ...preview.guestEnv,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: badPublishableKey,
      }),
    );
    const boundary = getBoundaryStatus("guest", {
      ...preview.guestEnv,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: badPublishableKey,
    });
    assert.equal(boundary.configured, false);
    recordDiagnostic(boundary);
    checksExecuted += 1;
  }

  // 6. Privileged and cross-app DB roles must fail closed
  for (const privilegedRole of [
    "postgres",
    "supabase_admin",
    "service_role",
    "coffee_owner",
    "coffee_maintenance",
    "coffee_realtime",
  ]) {
    assertThrowsClosed(`privileged DB role ${privilegedRole}`, () =>
      readGuestServerConfig({
        ...preview.guestEnv,
        GUEST_DATABASE_URL: `postgresql://${privilegedRole}.devproj111:${canaries.previewGuestDbPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      }),
    );
  }
  assertThrowsClosed("cross-app coffee_admin_app role in GUEST_DATABASE_URL", () =>
    readGuestServerConfig({
      ...preview.guestEnv,
      GUEST_DATABASE_URL: preview.adminEnv.ADMIN_DATABASE_URL,
    }),
  );
  assertThrowsClosed("cross-app coffee_guest_app role in ADMIN_DATABASE_URL", () =>
    readAdminServerConfig({
      ...preview.adminEnv,
      ADMIN_DATABASE_URL: preview.guestEnv.GUEST_DATABASE_URL,
    }),
  );

  // 7. Supabase project-ref mismatch and intra-tier Realtime signing mismatch must fail closed
  assertThrowsClosed("Supabase project-ref mismatch (pooler DB vs Supabase URL)", () =>
    readGuestServerConfig({
      ...preview.guestEnv,
      NEXT_PUBLIC_SUPABASE_URL: "https://prodproj999.supabase.co",
    }),
  );
  assertThrowsClosed("Supabase project-ref mismatch (direct DB host vs Supabase URL)", () =>
    readAdminServerConfig({
      ...preview.adminEnv,
      ADMIN_DATABASE_URL: `postgresql://coffee_admin_app:${canaries.prodAdminDbPw}@db.prodproj999.supabase.co:5432/postgres`,
    }),
  );
  assertReleaseFails(
    "mismatched guest vs admin Realtime signing keypair",
    {
      target: "preview",
      guestEnv: preview.guestEnv,
      adminEnv: {
        ...preview.adminEnv,
        REALTIME_SIGNING_PRIVATE_KEY_JWK: mismatchedRealtimeJwk,
      },
    },
    "GUEST_ADMIN_REALTIME_SIGNING_KEY_MISMATCH",
  );

  // 8. Cross-environment preview vs production isolation violations must fail closed
  assertIsolationFails(
    "preview pointing to production Supabase project and DB",
    {
      preview: {
        guestEnv: {
          ...preview.guestEnv,
          NEXT_PUBLIC_SUPABASE_URL: production.guestEnv.NEXT_PUBLIC_SUPABASE_URL,
          GUEST_DATABASE_URL: production.guestEnv.GUEST_DATABASE_URL,
        },
        adminEnv: {
          ...preview.adminEnv,
          NEXT_PUBLIC_SUPABASE_URL: production.adminEnv.NEXT_PUBLIC_SUPABASE_URL,
          ADMIN_DATABASE_URL: production.adminEnv.ADMIN_DATABASE_URL,
        },
      },
      production,
    },
    "ISOLATION_SHARED_SUPABASE_PROJECT",
  );
  assertIsolationFails(
    "preview sharing production GUEST_ORDER_TOKEN_SECRET",
    {
      preview: {
        guestEnv: {
          ...preview.guestEnv,
          GUEST_ORDER_TOKEN_SECRET: production.guestEnv.GUEST_ORDER_TOKEN_SECRET,
        },
        adminEnv: preview.adminEnv,
      },
      production,
    },
    "ISOLATION_SHARED_GUEST_ORDER_TOKEN_SECRET",
  );
  assertIsolationFails(
    "preview sharing production REALTIME_SIGNING_PRIVATE_KEY_JWK",
    {
      preview: {
        guestEnv: {
          ...preview.guestEnv,
          REALTIME_SIGNING_PRIVATE_KEY_JWK: prodRealtimeJwk,
        },
        adminEnv: {
          ...preview.adminEnv,
          REALTIME_SIGNING_PRIVATE_KEY_JWK: prodRealtimeJwk,
        },
      },
      production,
    },
    "ISOLATION_SHARED_REALTIME_SIGNING_KEY",
  );
  assertIsolationFails(
    "preview sharing production ADMIN_AUTHORIZED_HOST_EMAIL",
    {
      preview: {
        guestEnv: preview.guestEnv,
        adminEnv: {
          ...preview.adminEnv,
          ADMIN_AUTHORIZED_HOST_EMAIL: production.adminEnv.ADMIN_AUTHORIZED_HOST_EMAIL,
        },
      },
      production,
    },
    "ISOLATION_SHARED_AUTHORIZED_HOST_EMAIL",
  );

  // 9. Zero secret-leakage proof across all collected error messages and validation outputs
  const combinedDiagnostics = diagnosticsSink.join("\n");
  for (const [name, canaryValue] of Object.entries(canaries)) {
    assert.equal(
      combinedDiagnostics.includes(canaryValue),
      false,
      `Secret redaction failure: canary ${name} appeared in diagnostic output`,
    );
  }
  const jwkPrivateD = JSON.parse(previewRealtimeJwk).d;
  assert.equal(
    combinedDiagnostics.includes(jwkPrivateD),
    false,
    "Secret redaction failure: Realtime private JWK parameter d appeared in diagnostic output",
  );
  checksExecuted += 1;

  console.log(
    `E8 environment verification passed (${checksExecuted} tier, role, origin, isolation, and canary-redaction checks).`,
  );
}

const cli = parseCliArgs(process.argv.slice(2));
if (cli.fromEnv) {
  runFromEnvMode(cli.target);
} else {
  runOfflineVerificationMatrix();
}
