import { afterEach, describe, expect, it } from "vitest";
import {
  SERVER_ONLY_BOUNDARY_MARKER,
  assertServerOnly,
  getBoundaryStatus,
  readAdminServerConfig,
  readGuestServerConfig,
  readPublicBrowserConfig,
} from "../index.js";

describe("@coffee-please/server environment boundaries", () => {
  afterEach(() => {
    if ("window" in globalThis) {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it("exposes a stable boundary marker for static bundle verification", () => {
    expect(SERVER_ONLY_BOUNDARY_MARKER).toBe(
      "__COFFEE_PLEASE_SERVER_ONLY_BOUNDARY__",
    );
  });

  it("throws if executed in a browser-like runtime", () => {
    (globalThis as { window?: object }).window = {};
    expect(() => assertServerOnly()).toThrow(/server-only/i);
  });

  it("returns only public browser keys from readPublicBrowserConfig", () => {
    const config = readPublicBrowserConfig({
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_demo",
      GUEST_ORDER_TOKEN_SECRET: "do-not-expose",
      ADMIN_DATABASE_URL: "postgres://secret",
    });

    expect(config).toEqual({
      supabaseUrl: "https://example.supabase.co",
      supabasePublishableKey: "sb_publishable_demo",
    });
  });

  it("fails closed when guest server config is incomplete and excludes host credentials", () => {
    expect(() =>
      readGuestServerConfig({
        GUEST_APP_ORIGIN: "http://localhost:3000",
      }),
    ).toThrow(/GUEST_DATABASE_URL/);

    const valid = readGuestServerConfig({
      GUEST_APP_ORIGIN: "http://localhost:3000",
      GUEST_DATABASE_URL: "postgres://guest@localhost:5432/coffee_dev",
      GUEST_ORDER_TOKEN_SECRET: "0123456789abcdef0123456789abcdef",
      ADMIN_AUTHORIZED_HOST_EMAIL: "host@example.com",
    });

    expect(valid).toEqual({
      appOrigin: "http://localhost:3000",
      databaseUrl: "postgres://guest@localhost:5432/coffee_dev",
      orderTokenSecret: "0123456789abcdef0123456789abcdef",
    });
    expect("authorizedHostEmail" in valid).toBe(false);
  });

  it("fails closed when admin server config is incomplete and excludes guest token secrets", () => {
    expect(() =>
      readAdminServerConfig({
        ADMIN_APP_ORIGIN: "http://localhost:3001",
      }),
    ).toThrow(/ADMIN_DATABASE_URL/);

    const valid = readAdminServerConfig({
      ADMIN_APP_ORIGIN: "http://localhost:3001",
      ADMIN_DATABASE_URL: "postgres://admin@localhost:5432/coffee_dev",
      ADMIN_AUTHORIZED_HOST_EMAIL: "host@example.com",
      GUEST_ORDER_TOKEN_SECRET: "guest-only-secret",
    });

    expect(valid).toEqual({
      appOrigin: "http://localhost:3001",
      databaseUrl: "postgres://admin@localhost:5432/coffee_dev",
      authorizedHostEmail: "host@example.com",
    });
    expect("orderTokenSecret" in valid).toBe(false);
  });

  it("returns safe non-secret boundary diagnostics without leaking values", () => {
    const status = getBoundaryStatus("guest", {
      GUEST_APP_ORIGIN: "http://localhost:3000",
      GUEST_DATABASE_URL: "postgres://super-secret-password@localhost/db",
      GUEST_ORDER_TOKEN_SECRET: "ultra-secret-token-value-1234567890",
    });

    expect(status).toEqual({
      appTarget: "guest",
      configured: true,
      missingKeys: [],
    });
    expect(JSON.stringify(status)).not.toContain("super-secret-password");
    expect(JSON.stringify(status)).not.toContain("ultra-secret-token-value");
  });
});
