import { generateKeyPairSync } from "node:crypto";
import { cleanup, render, screen } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../packages/server/dist/boundary.js", () => ({
  SERVER_ONLY_BOUNDARY_MARKER: "__COFFEE_PLEASE_SERVER_ONLY_BOUNDARY__",
  assertServerOnly: () => {},
}));

import { POST as prepare } from "../app/api/guest/checkout/[attemptId]/prepare/route";
import GuestHomePage from "../app/page";
import { loadGuestMenu, readGuestRealtimePublicConfig } from "../lib/guest-http";

const attemptId = "ae17c183-f29b-4794-8f01-0cdd8ef09640";
const attemptContext = { params: Promise.resolve({ attemptId }) };

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const validRealtimeJwk = JSON.stringify({
  ...privateKey.export({ format: "jwk" }),
  alg: "ES256",
  kid: "guest-test-rt-key",
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("E8 S1 guest fail-closed preview and environment guards", () => {
  it("allows COFFEE_PLEASE_MENU_PREVIEW=1 only when VERCEL_ENV is unset or development", async () => {
    vi.stubEnv("GUEST_APP_ORIGIN", "");
    vi.stubEnv("GUEST_DATABASE_URL", "");
    vi.stubEnv("GUEST_ORDER_TOKEN_SECRET", "");
    vi.stubEnv("COFFEE_PLEASE_MENU_PREVIEW", "1");
    vi.stubEnv("VERCEL_ENV", "");

    expect(await loadGuestMenu()).toEqual({ status: "unconfigured" });
    render(await GuestHomePage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText("Servicio abierto")).toBeInTheDocument();
    cleanup();

    for (const deployedTier of ["preview", "production"] as const) {
      vi.stubEnv("VERCEL_ENV", deployedTier);
      expect(await loadGuestMenu()).toEqual({ status: "unavailable" });
      render(await GuestHomePage({ searchParams: Promise.resolve({}) }));
      expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
      cleanup();
    }
  });

  it("fails closed with 503 and no secret leakage when preview targets production or uses loopback origin", async () => {
    const canarySecret = "canary-guest-token-secret-e8-preview-leak";
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("COFFEE_PLEASE_DATA_ENV", "production");
    vi.stubEnv("GUEST_APP_ORIGIN", "https://preview-carta.coffeeplease.test");
    vi.stubEnv(
      "GUEST_DATABASE_URL",
      "postgresql://coffee_guest_app.devref111:canary-db-pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
    );
    vi.stubEnv("GUEST_ORDER_TOKEN_SECRET", canarySecret);

    const req = new NextRequest(
      `https://preview-carta.coffeeplease.test/api/guest/checkout/${attemptId}/prepare`,
      {
        method: "POST",
        headers: {
          origin: "https://preview-carta.coffeeplease.test",
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    const mismatchResponse = await prepare(req, attemptContext);
    expect(mismatchResponse.status).toBe(503);
    expect(mismatchResponse.headers.get("cache-control")).toBe("private, no-store");
    const mismatchText = await mismatchResponse.text();
    expect(mismatchText).toBe('{"ok":false,"code":"TEMPORARILY_UNAVAILABLE"}');
    expect(mismatchText).not.toContain(canarySecret);

    // Fix data env to development, but supply loopback origin in VERCEL_ENV=preview
    vi.stubEnv("COFFEE_PLEASE_DATA_ENV", "development");
    vi.stubEnv("GUEST_APP_ORIGIN", "http://localhost:3000");
    const loopbackReq = new NextRequest(
      `http://localhost:3000/api/guest/checkout/${attemptId}/prepare`,
      {
        method: "POST",
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    const loopbackResponse = await prepare(loopbackReq, attemptContext);
    expect(loopbackResponse.status).toBe(503);
    expect(await loopbackResponse.json()).toEqual({
      ok: false,
      code: "TEMPORARILY_UNAVAILABLE",
    });
  });

  it("withholds guest realtime public config if publishable key is privileged or Supabase URL is loopback in preview", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("COFFEE_PLEASE_DATA_ENV", "development");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://devref111.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_secret_do_not_expose_to_browser");
    vi.stubEnv("REALTIME_SIGNING_PRIVATE_KEY_JWK", validRealtimeJwk);

    expect(readGuestRealtimePublicConfig()).toBeUndefined();

    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_dev_valid");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321");
    expect(readGuestRealtimePublicConfig()).toBeUndefined();

    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://devref111.supabase.co");
    expect(readGuestRealtimePublicConfig()).toEqual({
      supabaseUrl: "https://devref111.supabase.co",
      supabasePublishableKey: "sb_publishable_dev_valid",
    });
  });

  it("fails closed with 503 and withholds realtime config when COFFEE_PLEASE_MENU_PREVIEW=1 is set in preview or production even with valid keys", async () => {
    const origin = "https://preview-carta.coffeeplease.test";
    for (const deployedTier of ["preview", "production"] as const) {
      vi.unstubAllEnvs();
      vi.stubEnv("VERCEL_ENV", deployedTier);
      vi.stubEnv("COFFEE_PLEASE_DATA_ENV", deployedTier === "preview" ? "development" : "production");
      vi.stubEnv("COFFEE_PLEASE_MENU_PREVIEW", "1");
      vi.stubEnv("GUEST_APP_ORIGIN", origin);
      vi.stubEnv(
        "GUEST_DATABASE_URL",
        "postgresql://coffee_guest_app.devref111:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      );
      vi.stubEnv("GUEST_ORDER_TOKEN_SECRET", "deployed-guest-order-token-secret-1111");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://devref111.supabase.co");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_dev_valid");
      vi.stubEnv("REALTIME_SIGNING_PRIVATE_KEY_JWK", validRealtimeJwk);

      expect(await loadGuestMenu()).toEqual({ status: "unavailable" });
      expect(readGuestRealtimePublicConfig()).toBeUndefined();

      const response = await prepare(
        new NextRequest(`${origin}/api/guest/checkout/${attemptId}/prepare`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: "{}",
        }),
        attemptContext,
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        code: "TEMPORARILY_UNAVAILABLE",
      });
    }
  });

  it("fails closed with 503 and no secret leakage when GUEST_DATABASE_URL contains query overrides or unscoped pooler username", async () => {
    const origin = "https://preview-carta.coffeeplease.test";
    const canaryPw = "canary_guest_query_override_pw_8821";
    const invalidDbUrls = [
      `postgresql://coffee_guest_app.devref111:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres?user=postgres.devref111`,
      `postgresql://coffee_guest_app:${canaryPw}@db.devref111.supabase.co:5432/postgres?host=127.0.0.1`,
      `postgresql://coffee_guest_app:${canaryPw}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
    ];

    for (const dbUrl of invalidDbUrls) {
      vi.unstubAllEnvs();
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("COFFEE_PLEASE_DATA_ENV", "development");
      vi.stubEnv("GUEST_APP_ORIGIN", origin);
      vi.stubEnv("GUEST_DATABASE_URL", dbUrl);
      vi.stubEnv("GUEST_ORDER_TOKEN_SECRET", "preview-guest-order-token-secret-1111");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://devref111.supabase.co");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_dev_valid");

      expect(await loadGuestMenu()).toEqual({ status: "unavailable" });
      const response = await prepare(
        new NextRequest(`${origin}/api/guest/checkout/${attemptId}/prepare`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: "{}",
        }),
        attemptContext,
      );
      expect(response.status).toBe(503);
      const text = await response.text();
      expect(text).toBe('{"ok":false,"code":"TEMPORARILY_UNAVAILABLE"}');
      expect(text).not.toContain(canaryPw);
    }
  });
});
