// @vitest-environment node
import type { CookieOptions } from "@supabase/ssr";
import type { User } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as callback } from "../app/auth/callback/route";
import { POST as login } from "../app/auth/login/route";
import { POST as logout } from "../app/auth/logout/route";
import { readAdminHost } from "../lib/admin-auth";

const sdk = vi.hoisted(() => ({
  createServerClient: vi.fn(),
  signInWithOAuth: vi.fn(),
  exchangeCodeForSession: vi.fn(),
  getUser: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock("@supabase/ssr", () => ({ createServerClient: sdk.createServerClient }));
vi.mock("../../../../packages/server/dist/boundary.js", () => ({
  assertServerOnly: () => {},
}));

const origin = "https://admin.coffee.test";
const supabaseUrl = "https://coffee.supabase.test";
const cookieKey = "__Host-coffee-please-admin-auth";
const verifierKey = `${cookieKey}-code-verifier`;
const providerUrl = `${supabaseUrl}/auth/v1/authorize?provider=google`;
const ownerEmail = "owner@example.test";
const subject = "82b4e1be-c6de-47a1-9e7c-9e35a2df9899";
const owner: User = {
  id: subject,
  role: "authenticated",
  email: ownerEmail,
  email_confirmed_at: "2031-01-01T00:00:00Z",
  created_at: "2031-01-01T00:00:00Z",
  aud: "authenticated",
  app_metadata: { provider: "google", providers: ["google"] },
  user_metadata: {},
  identities: [{
    id: "synthetic-google-id",
    identity_id: "synthetic-identity-id",
    user_id: subject,
    provider: "google",
    identity_data: { email: ownerEmail, email_verified: true },
  }],
};

type CookieBridge = {
  getAll(): { name: string; value: string }[];
  setAll(cookies: { name: string; value: string; options: CookieOptions }[], headers?: Record<string, string>): void;
};

let bridge: CookieBridge;
function request(path: string, headers: HeadersInit = {}, method = "GET") {
  return new NextRequest(origin + path, { headers, method });
}

function expectRedirect(response: NextResponse, to: string) {
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(to);
  expect(response.headers.get("cache-control")).toContain("no-store");
}

function expectCookie(response: NextResponse, name: string, details: Record<string, unknown>) {
  expect(response.cookies.get(name)).toMatchObject({
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    ...details,
  });
  expect(response.cookies.get(name)?.domain).toBeUndefined();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ADMIN_APP_ORIGIN", origin);
  vi.stubEnv("ADMIN_DATABASE_URL", "postgres://test/test");
  vi.stubEnv("ADMIN_AUTHORIZED_HOST_EMAIL", ownerEmail);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", supabaseUrl);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "synthetic-publishable-key");
  sdk.createServerClient.mockImplementation((_url, _key, options) => {
    bridge = options.cookies;
    return { auth: sdk };
  });
  sdk.getUser.mockResolvedValue({ data: { user: owner }, error: null });
  sdk.signInWithOAuth.mockImplementation(async () => {
    bridge.setAll([{
      name: verifierKey,
      value: "synthetic-verifier",
      options: { domain: ".coffee.test", path: "/wrong", sameSite: "none", httpOnly: false, secure: false },
    }], {});
    return { data: { url: providerUrl }, error: null };
  });
  sdk.exchangeCodeForSession.mockImplementation(async () => {
    bridge.setAll([{ name: `${cookieKey}.0`, value: "synthetic-session", options: {} }], {});
    return { data: { user: owner }, error: null };
  });
  sdk.signOut.mockResolvedValue({ error: null });
});
afterEach(() => vi.unstubAllEnvs());

describe("admin Google PKCE boundary", () => {
  it("requires the exact configured Origin for both auth forms before creating an SDK client", async () => {
    for (const [path, handler] of [["login", login], ["logout", logout]] as const) {
      for (const originHeader of [undefined, "null", "https://coffee.test", origin + "/", origin + ":444"]) {
        const response = await handler(request(`/auth/${path}`, originHeader ? { origin: originHeader } : {}, "POST"));
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(response.headers.get("set-cookie")).toBeNull();
      }
    }
    expect(sdk.createServerClient).not.toHaveBeenCalled();
  });

  it("starts Google PKCE with a configured callback and a host-only verifier", async () => {
    const response = await login(request("/auth/login?next=https://unrelated.test", {
      origin, "x-forwarded-host": "unrelated.test", "x-forwarded-proto": "http",
    }, "POST"));

    expectRedirect(response, providerUrl);
    expect(sdk.createServerClient).toHaveBeenCalledWith(supabaseUrl, "synthetic-publishable-key", expect.objectContaining({
      cookieOptions: expect.objectContaining({ name: cookieKey }),
    }));
    expect(sdk.signInWithOAuth).toHaveBeenCalledWith({
      provider: "google", options: { redirectTo: origin + "/auth/callback", skipBrowserRedirect: true },
    });
    expectCookie(response, verifierKey, { value: "synthetic-verifier" });
  });

  it("exchanges the callback code and verifies the owner before preserving the session", async () => {
    const req = request("/auth/callback?code=synthetic-code&next=https://unrelated.test", {
      cookie: `${verifierKey}=synthetic-verifier`,
      "x-forwarded-host": "unrelated.test",
    });
    sdk.getUser.mockImplementation(async () => {
      expect(bridge.getAll()).toContainEqual({ name: `${cookieKey}.0`, value: "synthetic-session" });
      return { data: { user: owner }, error: null };
    });

    const response = await callback(req);
    expectRedirect(response, origin + "/");
    expect(sdk.exchangeCodeForSession).toHaveBeenCalledWith("synthetic-code");
    expect(sdk.getUser).toHaveBeenCalledOnce();
    expectCookie(response, `${cookieKey}.0`, { value: "synthetic-session" });
  });

  it.each([
    { ...owner, email: "other@example.test" },
    { ...owner, email_confirmed_at: undefined },
    { ...owner, identities: [], user_metadata: { provider: "google", email_verified: true } },
    { ...owner, app_metadata: { provider: "email", providers: ["email", "google"] } },
    {
      ...owner,
      identities: owner.identities?.map((identity) => ({
        ...identity, identity_data: { email: ownerEmail, email_verified: false },
      })),
    },
  ])("denies and expires newly written session cookies for an unverified owner", async (user) => {
    sdk.getUser.mockResolvedValue({ data: { user }, error: null });
    const response = await callback(request("/auth/callback?code=synthetic-code", {
      cookie: `${cookieKey}.2=stale; ${verifierKey}=synthetic-verifier; unrelated=keep`,
    }));

    expectRedirect(response, origin + "/?auth=denied");
    for (const name of [`${cookieKey}.0`, `${cookieKey}.2`, verifierKey]) {
      expectCookie(response, name, { value: "", maxAge: 0 });
    }
    expect(response.cookies.has("unrelated")).toBe(false);
  });

  it("clears a stale callback without using a caller-supplied destination", async () => {
    const response = await callback(request("/auth/callback?error=access_denied&redirect=https://unrelated.test", {
      cookie: `${cookieKey}=stale; ${verifierKey}=synthetic-verifier`,
    }));
    expectRedirect(response, origin + "/?auth=denied");
    expectCookie(response, cookieKey, { value: "", maxAge: 0 });
    expectCookie(response, verifierKey, { value: "", maxAge: 0 });
    expect(sdk.exchangeCodeForSession).not.toHaveBeenCalled();
  });

  it("rejects a callback without a pending PKCE flow without deleting an existing session", async () => {
    const response = await callback(request("/auth/callback?code=synthetic-code", {
      cookie: `${cookieKey}=existing-session`,
    }));
    expectRedirect(response, origin + "/?auth=denied");
    expect(response.cookies.getAll()).toEqual([]);
    expect(sdk.createServerClient).not.toHaveBeenCalled();
  });

  it("preserves refresh cookies on both cookie views only for a verified host", async () => {
    const req = request("/api/admin/operations", { cookie: `${cookieKey}=stale` });
    const jar = new NextResponse();
    sdk.getUser.mockImplementation(async () => {
      bridge.setAll([{ name: cookieKey, value: "refreshed", options: { maxAge: 120 } }], {});
      return { data: { user: owner }, error: null };
    });

    expect(await readAdminHost(req, jar)).toMatchObject({
      status: "authenticated",
      session: { subject, provider: "google", email: ownerEmail, emailVerified: true },
    });
    expect(req.cookies.get(cookieKey)?.value).toBe("refreshed");
    expectCookie(jar, cookieKey, { value: "refreshed", maxAge: 120 });
  });

  it("returns unauthorized for a stale session but does not discard cookies during a provider outage", async () => {
    sdk.getUser.mockResolvedValueOnce({ data: { user: null }, error: { code: "refresh_token_not_found", status: 400 } });
    sdk.getUser.mockRejectedValueOnce(new Error("Synthetic provider outage"));
    const req = () => request("/api/admin/operations", { cookie: `${cookieKey}=stale` });
    const stale = new NextResponse();
    const outage = new NextResponse();

    expect(await readAdminHost(req(), stale)).toEqual({ status: "unauthorized" });
    expectCookie(stale, cookieKey, { value: "", maxAge: 0 });
    expect(await readAdminHost(req(), outage)).toEqual({ status: "unavailable" });
    expect(outage.cookies.getAll()).toEqual([]);
  });

  it("logs out only the local session, clears cookies and redirects home even if sign-out fails", async () => {
    sdk.signOut.mockRejectedValue(new Error("Synthetic provider outage"));
    const response = await logout(request("/auth/logout?next=https://unrelated.test", {
      origin, cookie: `${cookieKey}.0=synthetic-session; ${verifierKey}=synthetic-verifier; unrelated=keep`,
    }, "POST"));

    expectRedirect(response, origin + "/");
    expect(sdk.signOut).toHaveBeenCalledWith({ scope: "local" });
    expectCookie(response, `${cookieKey}.0`, { value: "", maxAge: 0 });
    expectCookie(response, verifierKey, { value: "", maxAge: 0 });
    expect(response.cookies.has("unrelated")).toBe(false);
  });
});

it("normalizes the verified owner's email and distinguishes provider unavailability", async () => {
  const user = { ...owner, email: " OWNER@EXAMPLE.TEST " };
  sdk.getUser.mockResolvedValueOnce({ data: { user }, error: null });

  expect(await readAdminHost(request("/api/admin/operations"), new NextResponse())).toMatchObject({
    status: "authenticated",
    session: { email: ownerEmail, provider: "google" },
  });
  expect(sdk.getUser).toHaveBeenCalledTimes(1);

  sdk.getUser.mockRejectedValueOnce(new Error("Provider offline"));
  expect(await readAdminHost(request("/api/admin/operations"), new NextResponse())).toEqual({
    status: "unavailable",
  });
});
