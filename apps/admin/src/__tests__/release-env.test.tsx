import { cleanup, render, screen } from "@testing-library/react";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  createServerClient: vi.fn(),
}));
vi.mock("@supabase/ssr", () => ({ createServerClient: sdk.createServerClient }));
vi.mock("../../../../packages/server/dist/boundary.js", () => ({
  SERVER_ONLY_BOUNDARY_MARKER: "__COFFEE_PLEASE_SERVER_ONLY_BOUNDARY__",
  assertServerOnly: () => {},
}));

import { POST as login } from "../app/auth/login/route";
import AdminHomePage from "../app/page";
import { readAdminHost } from "../lib/admin-auth";
import { readAdminOrigin } from "../lib/admin-origin";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("E8 S1 admin fail-closed origin, auth, and shell environment guards", () => {
  it("rejects loopback admin origins when VERCEL_ENV is preview or production while allowing local development", () => {
    vi.stubEnv("VERCEL_ENV", "");
    expect(readAdminOrigin("http://localhost:3001").origin).toBe("http://localhost:3001");

    vi.stubEnv("VERCEL_ENV", "development");
    expect(readAdminOrigin("http://127.0.0.1:3001").origin).toBe("http://127.0.0.1:3001");

    for (const deployedTier of ["preview", "production"] as const) {
      vi.stubEnv("VERCEL_ENV", deployedTier);
      for (const loopbackOrigin of [
        "http://localhost:3001",
        "http://127.0.0.1:3001",
        "http://[::1]:3001",
        "https://localhost:3001",
      ]) {
        expect(() => readAdminOrigin(loopbackOrigin)).toThrow(/Invalid admin application origin/);
      }
      expect(readAdminOrigin("https://preview-barra.coffeeplease.test").origin).toBe(
        "https://preview-barra.coffeeplease.test",
      );
    }
  });

  it("fails closed with 503 before creating a Supabase client when tier, role, publishable key, or project ref is invalid", async () => {
    const adminOrigin = "https://preview-barra.coffeeplease.test";
    const validBase = {
      VERCEL_ENV: "preview",
      COFFEE_PLEASE_DATA_ENV: "development",
      ADMIN_APP_ORIGIN: adminOrigin,
      ADMIN_DATABASE_URL:
        "postgresql://coffee_admin_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      ADMIN_AUTHORIZED_HOST_EMAIL: "dev-host@coffeeplease.test",
      NEXT_PUBLIC_SUPABASE_URL: "https://devref111.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dev_key",
    };

    const invalidCases: Array<Record<string, string>> = [
      { ...validBase, COFFEE_PLEASE_DATA_ENV: "production" },
      { ...validBase, ADMIN_APP_ORIGIN: "http://localhost:3001" },
      {
        ...validBase,
        ADMIN_DATABASE_URL:
          "postgresql://postgres.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      },
      {
        ...validBase,
        ADMIN_DATABASE_URL:
          "postgresql://coffee_guest_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      },
      {
        ...validBase,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_secret_canary_admin_do_not_use",
      },
      {
        ...validBase,
        NEXT_PUBLIC_SUPABASE_URL: "https://prodref999.supabase.co",
      },
    ];

    for (const envCase of invalidCases) {
      vi.unstubAllEnvs();
      for (const [k, v] of Object.entries(envCase)) {
        vi.stubEnv(k, v);
      }

      const reqOrigin = envCase["ADMIN_APP_ORIGIN"]!;
      const loginResponse = await login(
        new NextRequest(`${reqOrigin}/auth/login`, {
          method: "POST",
          headers: { origin: reqOrigin },
        }),
      );
      expect(loginResponse.status).toBe(503);
      expect(loginResponse.headers.get("cache-control")).toContain("no-store");

      const hostResult = await readAdminHost(
        new NextRequest(`${reqOrigin}/api/admin/operations`),
        new NextResponse(),
      );
      expect(hostResult).toEqual({ status: "unavailable" });
    }

    expect(sdk.createServerClient).not.toHaveBeenCalled();
  });

  it("renders AdminHomePage in unconfigured fail-closed state instead of crashing when public key is secret or preview tier mismatches", async () => {
    const secretCanary = "sb_secret_admin_page_canary_8899";
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("COFFEE_PLEASE_DATA_ENV", "development");
    vi.stubEnv("ADMIN_APP_ORIGIN", "https://preview-barra.coffeeplease.test");
    vi.stubEnv(
      "ADMIN_DATABASE_URL",
      "postgresql://coffee_admin_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
    );
    vi.stubEnv("ADMIN_AUTHORIZED_HOST_EMAIL", "dev-host@coffeeplease.test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://devref111.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", secretCanary);

    const view = render(await AdminHomePage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
    expect(screen.queryByText(/Entorno del servidor listo/)).not.toBeInTheDocument();
    expect(view.container.innerHTML).not.toContain(secretCanary);
  });

  it("fails closed with 503 and zero secret leakage when COFFEE_PLEASE_MENU_PREVIEW=1 is set in deployed tier or ADMIN_DATABASE_URL uses query overrides or unscoped pooler username", async () => {
    const adminOrigin = "https://preview-barra.coffeeplease.test";
    const canaryPw = "canary_admin_query_override_pw_9932";
    const validBase = {
      VERCEL_ENV: "preview",
      COFFEE_PLEASE_DATA_ENV: "development",
      ADMIN_APP_ORIGIN: adminOrigin,
      ADMIN_DATABASE_URL: `postgresql://coffee_admin_app.devref111:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      ADMIN_AUTHORIZED_HOST_EMAIL: "dev-host@coffeeplease.test",
      NEXT_PUBLIC_SUPABASE_URL: "https://devref111.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dev_key",
    };

    const probes: Array<Record<string, string>> = [
      { ...validBase, COFFEE_PLEASE_MENU_PREVIEW: "1" },
      {
        ...validBase,
        ADMIN_DATABASE_URL: `postgresql://coffee_admin_app.devref111:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres?user=postgres.devref111`,
      },
      {
        ...validBase,
        ADMIN_DATABASE_URL: `postgresql://coffee_admin_app:${canaryPw}@db.devref111.supabase.co:5432/postgres?host=127.0.0.1`,
      },
      {
        ...validBase,
        ADMIN_DATABASE_URL: `postgresql://coffee_admin_app:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
      },
    ];

    for (const envCase of probes) {
      vi.unstubAllEnvs();
      for (const [k, v] of Object.entries(envCase)) {
        vi.stubEnv(k, v);
      }

      const loginResponse = await login(
        new NextRequest(`${adminOrigin}/auth/login`, {
          method: "POST",
          headers: { origin: adminOrigin },
        }),
      );
      expect(loginResponse.status).toBe(503);
      expect(loginResponse.headers.get("cache-control")).toContain("no-store");
      expect(await loginResponse.text()).not.toContain(canaryPw);

      const hostResult = await readAdminHost(
        new NextRequest(`${adminOrigin}/api/admin/operations`),
        new NextResponse(),
      );
      expect(hostResult).toEqual({ status: "unavailable" });
      expect(JSON.stringify(hostResult)).not.toContain(canaryPw);
    }

    expect(sdk.createServerClient).not.toHaveBeenCalled();
  });
});
