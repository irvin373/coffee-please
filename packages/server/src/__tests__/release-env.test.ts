import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import * as serverExports from "../index.js";
import {
  getBoundaryStatus,
  readAdminServerConfig,
  readGuestServerConfig,
  readPublicBrowserConfig,
  type EnvRecord,
} from "../index.js";

function createEs256JwkString(kid: string): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return JSON.stringify({
    ...privateKey.export({ format: "jwk" }),
    alg: "ES256",
    kid,
  });
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.synthetic_signature`;
}

const PREVIEW_SIGNING_JWK = createEs256JwkString("preview-rt-key-1");
const PROD_SIGNING_JWK = createEs256JwkString("prod-rt-key-1");
const OTHER_SIGNING_JWK = createEs256JwkString("other-rt-key-2");

function makePreviewPair(): { guestEnv: EnvRecord; adminEnv: EnvRecord } {
  const shared = {
    VERCEL_ENV: "preview",
    COFFEE_PLEASE_DATA_ENV: "development",
    NEXT_PUBLIC_SUPABASE_URL: "https://devref111.supabase.co",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dev_safe_key_111",
    REALTIME_SIGNING_PRIVATE_KEY_JWK: PREVIEW_SIGNING_JWK,
  };
  return {
    guestEnv: {
      ...shared,
      GUEST_APP_ORIGIN: "https://preview-carta.coffeeplease.test",
      GUEST_DATABASE_URL:
        "postgresql://coffee_guest_app.devref111:dev_guest_pw_secret_111@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      GUEST_ORDER_TOKEN_SECRET: "preview-guest-order-token-secret-1111",
    },
    adminEnv: {
      ...shared,
      ADMIN_APP_ORIGIN: "https://preview-barra.coffeeplease.test",
      ADMIN_DATABASE_URL:
        "postgresql://coffee_admin_app.devref111:dev_admin_pw_secret_111@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      ADMIN_AUTHORIZED_HOST_EMAIL: "dev-host@coffeeplease.test",
    },
  };
}

function makeProductionPair(): { guestEnv: EnvRecord; adminEnv: EnvRecord } {
  const shared = {
    VERCEL_ENV: "production",
    COFFEE_PLEASE_DATA_ENV: "production",
    NEXT_PUBLIC_SUPABASE_URL: "https://prodref999.supabase.co",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_prod_safe_key_999",
    REALTIME_SIGNING_PRIVATE_KEY_JWK: PROD_SIGNING_JWK,
  };
  return {
    guestEnv: {
      ...shared,
      GUEST_APP_ORIGIN: "https://carta.coffeeplease.test",
      GUEST_DATABASE_URL:
        "postgresql://coffee_guest_app.prodref999:prod_guest_pw_secret_999@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      GUEST_ORDER_TOKEN_SECRET: "production-guest-order-token-secret-9999",
    },
    adminEnv: {
      ...shared,
      ADMIN_APP_ORIGIN: "https://barra.coffeeplease.test",
      ADMIN_DATABASE_URL:
        "postgresql://coffee_admin_app.prodref999:prod_admin_pw_secret_999@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      ADMIN_AUTHORIZED_HOST_EMAIL: "approved-host@coffeeplease.test",
    },
  };
}

describe("E8 S1 environment-tier, role, origin, and secret-isolation guards", () => {
  it("enforces VERCEL_ENV and COFFEE_PLEASE_DATA_ENV tier binding without third environments", () => {
    const previewPair = makePreviewPair();
    const prodPair = makeProductionPair();

    expect(readGuestServerConfig(previewPair.guestEnv).appOrigin).toBe(
      "https://preview-carta.coffeeplease.test",
    );
    expect(readAdminServerConfig(prodPair.adminEnv).appOrigin).toBe(
      "https://barra.coffeeplease.test",
    );

    // Reject unknown deployment or data environments (no staging tier)
    expect(() =>
      readGuestServerConfig({ ...previewPair.guestEnv, VERCEL_ENV: "staging" }),
    ).toThrow(/VERCEL_ENV/);
    expect(() =>
      readGuestServerConfig({ ...previewPair.guestEnv, COFFEE_PLEASE_DATA_ENV: "staging" }),
    ).toThrow(/COFFEE_PLEASE_DATA_ENV/);

    // Preview must require COFFEE_PLEASE_DATA_ENV=development and never fall back to production
    expect(() =>
      readGuestServerConfig({ ...previewPair.guestEnv, COFFEE_PLEASE_DATA_ENV: undefined }),
    ).toThrow(/COFFEE_PLEASE_DATA_ENV/);
    expect(() =>
      readGuestServerConfig({ ...previewPair.guestEnv, COFFEE_PLEASE_DATA_ENV: "production" }),
    ).toThrow(/COFFEE_PLEASE_DATA_ENV/);
    expect(() =>
      readAdminServerConfig({ ...previewPair.adminEnv, COFFEE_PLEASE_DATA_ENV: "production" }),
    ).toThrow(/COFFEE_PLEASE_DATA_ENV/);

    // Production must require COFFEE_PLEASE_DATA_ENV=production
    expect(() =>
      readGuestServerConfig({ ...prodPair.guestEnv, COFFEE_PLEASE_DATA_ENV: undefined }),
    ).toThrow(/COFFEE_PLEASE_DATA_ENV/);
    expect(() =>
      readAdminServerConfig({ ...prodPair.adminEnv, COFFEE_PLEASE_DATA_ENV: "development" }),
    ).toThrow(/COFFEE_PLEASE_DATA_ENV/);

    // Explicit VERCEL_ENV=development must reject COFFEE_PLEASE_DATA_ENV=production
    expect(() =>
      readGuestServerConfig({
        GUEST_APP_ORIGIN: "http://localhost:3000",
        GUEST_DATABASE_URL: "postgresql://coffee_guest_app:pw@127.0.0.1:5432/postgres",
        GUEST_ORDER_TOKEN_SECRET: "local-dev-order-token-secret-1234",
        VERCEL_ENV: "development",
        COFFEE_PLEASE_DATA_ENV: "production",
      }),
    ).toThrow(/COFFEE_PLEASE_DATA_ENV/);
  });

  it("allows loopback origins only in unset or development VERCEL_ENV and requires exact HTTPS origins in preview/production", () => {
    for (const loopbackOrigin of [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "https://localhost:3000",
    ]) {
      expect(
        readGuestServerConfig({
          GUEST_APP_ORIGIN: loopbackOrigin,
          GUEST_DATABASE_URL: "postgresql://coffee_guest_app:pw@127.0.0.1:5432/postgres",
          GUEST_ORDER_TOKEN_SECRET: "local-dev-order-token-secret-1234",
        }).appOrigin,
      ).toBe(loopbackOrigin);

      expect(() =>
        readGuestServerConfig({
          VERCEL_ENV: "preview",
          COFFEE_PLEASE_DATA_ENV: "development",
          GUEST_APP_ORIGIN: loopbackOrigin,
          GUEST_DATABASE_URL:
            "postgresql://coffee_guest_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
          GUEST_ORDER_TOKEN_SECRET: "preview-guest-order-token-secret-1111",
        }),
      ).toThrow(/GUEST_APP_ORIGIN/);

      expect(() =>
        readAdminServerConfig({
          VERCEL_ENV: "production",
          COFFEE_PLEASE_DATA_ENV: "production",
          ADMIN_APP_ORIGIN: loopbackOrigin,
          ADMIN_DATABASE_URL:
            "postgresql://coffee_admin_app.prodref999:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
          ADMIN_AUTHORIZED_HOST_EMAIL: "host@coffeeplease.test",
        }),
      ).toThrow(/ADMIN_APP_ORIGIN/);
    }

    for (const malformedOrigin of [
      "https://carta.coffeeplease.test/",
      "https://carta.coffeeplease.test/menu",
      "https://carta.coffeeplease.test?x=1",
      "http://carta.coffeeplease.test",
    ]) {
      expect(() =>
        readGuestServerConfig({
          GUEST_APP_ORIGIN: malformedOrigin,
          GUEST_DATABASE_URL: "postgresql://coffee_guest_app:pw@127.0.0.1:5432/postgres",
          GUEST_ORDER_TOKEN_SECRET: "local-dev-order-token-secret-1234",
        }),
      ).toThrow(/GUEST_APP_ORIGIN/);
    }
  });

  it("rejects privileged and cross-app database roles across direct and pooler URLs", () => {
    const privilegedRoles = [
      "postgres",
      "supabase_admin",
      "supabase_auth_admin",
      "supabase_storage_admin",
      "service_role",
      "coffee_owner",
      "coffee_maintenance",
      "coffee_realtime",
    ];

    for (const role of privilegedRoles) {
      expect(() =>
        readGuestServerConfig({
          GUEST_APP_ORIGIN: "http://localhost:3000",
          GUEST_DATABASE_URL: `postgresql://${role}:pw@127.0.0.1:5432/postgres`,
          GUEST_ORDER_TOKEN_SECRET: "local-dev-order-token-secret-1234",
        }),
      ).toThrow(/GUEST_DATABASE_URL/);

      expect(() =>
        readAdminServerConfig({
          ADMIN_APP_ORIGIN: "http://localhost:3001",
          ADMIN_DATABASE_URL: `postgresql://${role}.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
          ADMIN_AUTHORIZED_HOST_EMAIL: "host@coffeeplease.test",
        }),
      ).toThrow(/ADMIN_DATABASE_URL/);
    }

    // Cross-app roles must fail closed
    expect(() =>
      readGuestServerConfig({
        GUEST_APP_ORIGIN: "http://localhost:3000",
        GUEST_DATABASE_URL:
          "postgresql://coffee_admin_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
        GUEST_ORDER_TOKEN_SECRET: "local-dev-order-token-secret-1234",
      }),
    ).toThrow(/GUEST_DATABASE_URL/);

    expect(() =>
      readAdminServerConfig({
        ADMIN_APP_ORIGIN: "http://localhost:3001",
        ADMIN_DATABASE_URL:
          "postgresql://coffee_guest_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
        ADMIN_AUTHORIZED_HOST_EMAIL: "host@coffeeplease.test",
      }),
    ).toThrow(/ADMIN_DATABASE_URL/);
  });

  it("rejects privileged keys in NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, invalid Supabase URLs, and project-ref mismatches", () => {
    for (const forbiddenKey of [
      "sb_secret_live_super_privileged_key",
      makeFakeJwt({ role: "service_role", iss: "supabase" }),
      makeFakeJwt({ role: "supabase_admin", iss: "supabase" }),
      makeFakeJwt({ role: "postgres", iss: "supabase" }),
    ]) {
      expect(() =>
        readPublicBrowserConfig({
          NEXT_PUBLIC_SUPABASE_URL: "https://devref111.supabase.co",
          NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: forbiddenKey,
        }),
      ).toThrow(/NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY/);
    }

    // Non-privileged anon JWT or sb_publishable_* key remains allowed
    expect(
      readPublicBrowserConfig({
        NEXT_PUBLIC_SUPABASE_URL: "https://devref111.supabase.co",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: makeFakeJwt({ role: "anon", iss: "supabase" }),
      }).supabaseUrl,
    ).toBe("https://devref111.supabase.co");

    // Preview/production require HTTPS non-loopback NEXT_PUBLIC_SUPABASE_URL
    expect(() =>
      readPublicBrowserConfig({
        VERCEL_ENV: "preview",
        COFFEE_PLEASE_DATA_ENV: "development",
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dev_key",
      }),
    ).toThrow(/NEXT_PUBLIC_SUPABASE_URL/);

    // Project-ref mismatch between NEXT_PUBLIC_SUPABASE_URL and pooler/direct DB URLs must fail closed
    const previewPair = makePreviewPair();
    expect(() =>
      readGuestServerConfig({
        ...previewPair.guestEnv,
        NEXT_PUBLIC_SUPABASE_URL: "https://prodref999.supabase.co",
      }),
    ).toThrow(/NEXT_PUBLIC_SUPABASE_URL|GUEST_DATABASE_URL/);

    expect(() =>
      readAdminServerConfig({
        ...previewPair.adminEnv,
        ADMIN_DATABASE_URL: "postgresql://coffee_admin_app:pw@db.prodref999.supabase.co:5432/postgres",
      }),
    ).toThrow(/NEXT_PUBLIC_SUPABASE_URL|ADMIN_DATABASE_URL/);
  });

  it("fails closed in getBoundaryStatus and never leaks canary secret material in errors or diagnostics", () => {
    const canaries = [
      "canary-db-password-alpha-9001",
      "canary-order-token-beta-9002",
      "sb_secret_canary_gamma_9003",
      "canary-host-delta-9004@secret.invalid",
    ];
    const brokenEnv: EnvRecord = {
      VERCEL_ENV: "preview",
      COFFEE_PLEASE_DATA_ENV: "production",
      GUEST_APP_ORIGIN: "http://localhost:3000",
      GUEST_DATABASE_URL: `postgresql://postgres:${canaries[0]}@db.prodref999.supabase.co:5432/postgres`,
      GUEST_ORDER_TOKEN_SECRET: canaries[1],
      ADMIN_APP_ORIGIN: "http://127.0.0.1:3001",
      ADMIN_DATABASE_URL: `postgresql://coffee_guest_app:${canaries[0]}@db.prodref999.supabase.co:5432/postgres`,
      ADMIN_AUTHORIZED_HOST_EMAIL: canaries[3],
      NEXT_PUBLIC_SUPABASE_URL: "https://devref111.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: canaries[2],
    };

    const guestBoundary = getBoundaryStatus("guest", brokenEnv);
    const adminBoundary = getBoundaryStatus("admin", brokenEnv);
    expect(guestBoundary.configured).toBe(false);
    expect(adminBoundary.configured).toBe(false);
    expect(guestBoundary.issues?.length).toBeGreaterThan(0);
    expect(adminBoundary.issues?.length).toBeGreaterThan(0);

    const capturedOutputs: string[] = [
      JSON.stringify(guestBoundary),
      JSON.stringify(adminBoundary),
    ];

    for (const fn of [
      () => readGuestServerConfig(brokenEnv),
      () => readAdminServerConfig(brokenEnv),
      () => readPublicBrowserConfig(brokenEnv),
    ]) {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      capturedOutputs.push((caught as Error).message, inspect(caught));
    }

    const combined = capturedOutputs.join("\n");
    for (const canary of canaries) {
      expect(combined).not.toContain(canary);
    }
  });

  it("validates paired release targets and cross-environment isolation between preview and production", () => {
    const validateReleaseEnvironment = (
      serverExports as Record<string, unknown>
    )["validateReleaseEnvironment"] as (input: {
      target: "preview" | "production";
      guestEnv: EnvRecord;
      adminEnv: EnvRecord;
    }) => {
      ok: boolean;
      adminAuthCallbackUrl?: string;
      issues?: readonly { code: string; keys: readonly string[]; message: string }[];
    };

    const validateEnvironmentIsolation = (
      serverExports as Record<string, unknown>
    )["validateEnvironmentIsolation"] as (input: {
      preview: { guestEnv: EnvRecord; adminEnv: EnvRecord };
      production: { guestEnv: EnvRecord; adminEnv: EnvRecord };
    }) => {
      ok: boolean;
      issues?: readonly { code: string; keys: readonly string[]; message: string }[];
    };

    expect(typeof validateReleaseEnvironment).toBe("function");
    expect(typeof validateEnvironmentIsolation).toBe("function");

    const preview = makePreviewPair();
    const production = makeProductionPair();

    const previewResult = validateReleaseEnvironment({
      target: "preview",
      ...preview,
    });
    expect(previewResult.ok).toBe(true);
    expect(previewResult.adminAuthCallbackUrl).toBe(
      "https://preview-barra.coffeeplease.test/auth/callback",
    );

    const productionResult = validateReleaseEnvironment({
      target: "production",
      ...production,
    });
    expect(productionResult.ok).toBe(true);
    expect(productionResult.adminAuthCallbackUrl).toBe(
      "https://barra.coffeeplease.test/auth/callback",
    );

    // Same hostname across guest and admin in deployed tier must fail
    const sameHostResult = validateReleaseEnvironment({
      target: "preview",
      guestEnv: preview.guestEnv,
      adminEnv: {
        ...preview.adminEnv,
        ADMIN_APP_ORIGIN: preview.guestEnv["GUEST_APP_ORIGIN"],
      },
    });
    expect(sameHostResult.ok).toBe(false);

    // Mismatched Realtime signing keypair within an environment must fail
    const mismatchedRealtimeResult = validateReleaseEnvironment({
      target: "preview",
      guestEnv: preview.guestEnv,
      adminEnv: {
        ...preview.adminEnv,
        REALTIME_SIGNING_PRIVATE_KEY_JWK: OTHER_SIGNING_JWK,
      },
    });
    expect(mismatchedRealtimeResult.ok).toBe(false);

    // Valid isolated preview vs production passes
    expect(validateEnvironmentIsolation({ preview, production }).ok).toBe(true);

    // Any shared backend, secret, signing key, or host identity across preview & production fails
    expect(
      validateEnvironmentIsolation({
        preview: {
          guestEnv: {
            ...preview.guestEnv,
            GUEST_ORDER_TOKEN_SECRET: production.guestEnv["GUEST_ORDER_TOKEN_SECRET"],
          },
          adminEnv: preview.adminEnv,
        },
        production,
      }).ok,
    ).toBe(false);

    expect(
      validateEnvironmentIsolation({
        preview: {
          guestEnv: {
            ...preview.guestEnv,
            REALTIME_SIGNING_PRIVATE_KEY_JWK: PROD_SIGNING_JWK,
          },
          adminEnv: {
            ...preview.adminEnv,
            REALTIME_SIGNING_PRIVATE_KEY_JWK: PROD_SIGNING_JWK,
          },
        },
        production,
      }).ok,
    ).toBe(false);

    expect(
      validateEnvironmentIsolation({
        preview: {
          guestEnv: preview.guestEnv,
          adminEnv: {
            ...preview.adminEnv,
            ADMIN_AUTHORIZED_HOST_EMAIL: production.adminEnv["ADMIN_AUTHORIZED_HOST_EMAIL"],
          },
        },
        production,
      }).ok,
    ).toBe(false);

    expect(
      validateEnvironmentIsolation({
        preview: {
          guestEnv: {
            ...preview.guestEnv,
            NEXT_PUBLIC_SUPABASE_URL: production.guestEnv["NEXT_PUBLIC_SUPABASE_URL"],
            GUEST_DATABASE_URL: production.guestEnv["GUEST_DATABASE_URL"],
          },
          adminEnv: {
            ...preview.adminEnv,
            NEXT_PUBLIC_SUPABASE_URL: production.adminEnv["NEXT_PUBLIC_SUPABASE_URL"],
            ADMIN_DATABASE_URL: production.adminEnv["ADMIN_DATABASE_URL"],
          },
        },
        production,
      }).ok,
    ).toBe(false);
  });

  it("executes scripts/verify-e8-env.mjs offline matrix and --from-env mode without leaking canary secrets", () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../..",
    );
    const scriptPath = path.join(repoRoot, "scripts", "verify-e8-env.mjs");

    const defaultOutput = execFileSync(process.execPath, [scriptPath], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(defaultOutput).toMatch(/E8 environment verification passed/i);

    const preview = makePreviewPair();
    const validFromEnv = spawnSync(
      process.execPath,
      [scriptPath, "--from-env", "--target=preview"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"],
          ...preview.guestEnv,
          ...preview.adminEnv,
        },
      },
    );
    expect(validFromEnv.status).toBe(0);

    const canaryToken = "canary-cli-guest-token-secret-7744";
    const canaryDbPw = "canary-cli-db-password-5522";
    const canarySecretKey = "sb_secret_canary_cli_3311";
    const failingFromEnv = spawnSync(
      process.execPath,
      [scriptPath, "--from-env", "--target=preview"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"],
          ...preview.guestEnv,
          ...preview.adminEnv,
          COFFEE_PLEASE_DATA_ENV: "production",
          GUEST_DATABASE_URL: `postgresql://postgres.prodref999:${canaryDbPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
          GUEST_ORDER_TOKEN_SECRET: canaryToken,
          NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: canarySecretKey,
        },
      },
    );
    expect(failingFromEnv.status).toBe(1);
    const combinedCliOutput = `${failingFromEnv.stdout}\n${failingFromEnv.stderr}`;
    expect(combinedCliOutput).not.toContain(canaryToken);
    expect(combinedCliOutput).not.toContain(canaryDbPw);
    expect(combinedCliOutput).not.toContain(canarySecretKey);
  });

  it("rejects COFFEE_PLEASE_MENU_PREVIEW=1 across server config readers, boundary status, and admin release env in preview/production", () => {
    const preview = makePreviewPair();
    const production = makeProductionPair();

    for (const pair of [preview, production]) {
      const guestWithMenuPreview: EnvRecord = {
        ...pair.guestEnv,
        COFFEE_PLEASE_MENU_PREVIEW: "1",
      };
      const adminWithMenuPreview: EnvRecord = {
        ...pair.adminEnv,
        COFFEE_PLEASE_MENU_PREVIEW: "1",
      };

      expect(() => readGuestServerConfig(guestWithMenuPreview)).toThrow(
        /COFFEE_PLEASE_MENU_PREVIEW/,
      );
      expect(() => readAdminServerConfig(adminWithMenuPreview)).toThrow(
        /COFFEE_PLEASE_MENU_PREVIEW/,
      );
      expect(() => readPublicBrowserConfig(guestWithMenuPreview)).toThrow(
        /COFFEE_PLEASE_MENU_PREVIEW/,
      );
      expect(getBoundaryStatus("guest", guestWithMenuPreview).configured).toBe(false);
      expect(getBoundaryStatus("admin", adminWithMenuPreview).configured).toBe(false);
    }

    const validateReleaseEnvironment = (
      serverExports as Record<string, unknown>
    )["validateReleaseEnvironment"] as (input: {
      target: "preview" | "production";
      guestEnv: EnvRecord;
      adminEnv: EnvRecord;
    }) => { ok: boolean };

    expect(
      validateReleaseEnvironment({
        target: "preview",
        guestEnv: preview.guestEnv,
        adminEnv: { ...preview.adminEnv, COFFEE_PLEASE_MENU_PREVIEW: "1" },
      }).ok,
    ).toBe(false);
  });

  it("rejects pg connection-string query-parameter overrides and unscoped Supabase pooler usernames without leaking secrets", () => {
    const preview = makePreviewPair();
    const production = makeProductionPair();
    const canaryPw = "canary_query_override_secret_pw_4455";

    const validateReleaseEnvironment = (
      serverExports as Record<string, unknown>
    )["validateReleaseEnvironment"] as (input: {
      target: "preview" | "production";
      guestEnv: EnvRecord;
      adminEnv: EnvRecord;
    }) => { ok: boolean; issues?: unknown };

    const validateEnvironmentIsolation = (
      serverExports as Record<string, unknown>
    )["validateEnvironmentIsolation"] as (input: {
      preview: { guestEnv: EnvRecord; adminEnv: EnvRecord };
      production: { guestEnv: EnvRecord; adminEnv: EnvRecord };
    }) => { ok: boolean };

    const dangerousGuestCases: ReadonlyArray<{ label: string; url: string }> = [
      {
        label: "query user privileged override",
        url: `postgresql://coffee_guest_app.devref111:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres?user=postgres.devref111`,
      },
      {
        label: "query user cross-app override",
        url: `postgresql://coffee_guest_app.devref111:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres?user=coffee_admin_app.devref111`,
      },
      {
        label: "query host loopback override",
        url: `postgresql://coffee_guest_app:${canaryPw}@db.devref111.supabase.co:5432/postgres?host=127.0.0.1`,
      },
      {
        label: "query host cross-project override",
        url: `postgresql://coffee_guest_app:${canaryPw}@db.devref111.supabase.co:5432/postgres?host=db.prodref999.supabase.co`,
      },
      {
        label: "query port override",
        url: `postgresql://coffee_guest_app:${canaryPw}@db.devref111.supabase.co:5432/postgres?port=6543`,
      },
      {
        label: "query libpq options override",
        url: `postgresql://coffee_guest_app:${canaryPw}@db.devref111.supabase.co:5432/postgres?options=-c%20role%3Dpostgres`,
      },
      {
        label: "unscoped Supabase shared pooler username without project ref",
        url: `postgresql://coffee_guest_app:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      },
    ];

    for (const { label, url } of dangerousGuestCases) {
      const envCase: EnvRecord = {
        ...preview.guestEnv,
        GUEST_DATABASE_URL: url,
      };
      let caught: unknown;
      try {
        readGuestServerConfig(envCase);
      } catch (error) {
        caught = error;
      }
      expect(caught, `Expected throw for ${label}`).toBeInstanceOf(Error);
      expect(`${(caught as Error).message}\n${inspect(caught)}`).not.toContain(canaryPw);

      const boundary = getBoundaryStatus("guest", envCase);
      expect(boundary.configured, `Expected unconfigured boundary for ${label}`).toBe(false);
      expect(JSON.stringify(boundary)).not.toContain(canaryPw);

      const release = validateReleaseEnvironment({
        target: "preview",
        guestEnv: envCase,
        adminEnv: preview.adminEnv,
      });
      expect(release.ok, `Expected release validation failure for ${label}`).toBe(false);
      expect(JSON.stringify(release)).not.toContain(canaryPw);
    }

    expect(() =>
      readGuestServerConfig({
        GUEST_APP_ORIGIN: "http://localhost:3000",
        GUEST_DATABASE_URL: `postgresql://127.0.0.1:5432/postgres?user=postgres&password=${canaryPw}`,
        GUEST_ORDER_TOKEN_SECRET: "local-dev-order-token-secret-1234",
      }),
    ).toThrow(/GUEST_DATABASE_URL/);

    expect(
      readGuestServerConfig({
        ...preview.guestEnv,
        GUEST_DATABASE_URL:
          "postgresql://coffee_guest_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres?sslmode=require&pgbouncer=true",
      }).appOrigin,
    ).toBe("https://preview-carta.coffeeplease.test");

    expect(
      validateEnvironmentIsolation({
        preview: {
          guestEnv: {
            ...preview.guestEnv,
            GUEST_DATABASE_URL:
              "postgresql://coffee_guest_app:pw@db.devref111.supabase.co:5432/postgres?host=db.prodref999.supabase.co",
          },
          adminEnv: preview.adminEnv,
        },
        production,
      }).ok,
    ).toBe(false);
  });

  it("rejects --target passed without --from-env and ADMIN_COFFEE_PLEASE_MENU_PREVIEW=1 in scripts/verify-e8-env.mjs", () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../..",
    );
    const scriptPath = path.join(repoRoot, "scripts", "verify-e8-env.mjs");

    for (const args of [
      ["--target=production"],
      ["--target=preview"],
      ["--target=bogus"],
      ["--target="],
    ]) {
      const res = spawnSync(process.execPath, [scriptPath, ...args], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { PATH: process.env["PATH"] },
      });
      expect(res.status, `Expected exit 1 for ${args.join(" ")}`).toBe(1);
    }

    const preview = makePreviewPair();
    const adminPreviewFlag = spawnSync(
      process.execPath,
      [scriptPath, "--from-env", "--target=preview"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"],
          ...preview.guestEnv,
          ...preview.adminEnv,
          GUEST_COFFEE_PLEASE_MENU_PREVIEW: "0",
          ADMIN_COFFEE_PLEASE_MENU_PREVIEW: "1",
        },
      },
    );
    expect(adminPreviewFlag.status).toBe(1);
  });
});
