// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../app/api/admin/operations/route";
import { GET as GET_REALTIME } from "../app/api/admin/realtime/route";

const mock = vi.hoisted(() => ({
  identity: vi.fn(),
  config: vi.fn(),
  signingConfig: vi.fn(),
  issueHostCred: vi.fn(),
  pool: vi.fn(),
  menu: vi.fn(),
  queue: vi.fn(),
  service: vi.fn(),
  drink: vi.fn(),
  transition: vi.fn(),
}));
vi.mock("../lib/admin-auth", () => ({ readAdminHost: mock.identity }));
vi.mock("@coffee-please/server", () => ({
  UUID_PATTERN: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  readAdminServerConfig: mock.config,
  readRealtimeSigningConfig: mock.signingConfig,
  issueHostRealtimeCredential: mock.issueHostCred,
  createPgPoolDatabase: mock.pool,
  getPublicMenuAvailability: mock.menu,
  listHostOrders: mock.queue,
  setServiceAcceptingOrders: mock.service,
  setDrinkAvailability: mock.drink,
  transitionHostOrderItem: mock.transition,
}));

const origin = "https://admin.example.test";
const config = { appOrigin: origin, databaseUrl: "postgresql://synthetic", authorizedHostEmail: "owner@example.test" };
const session = { role: "authenticated", email: config.authorizedHostEmail, emailVerified: true, provider: "google" };
const db = { name: "disposable" };
const orderId = "d1011111-1111-4111-8111-111111111111";
const itemId = "a2011111-1111-4111-8111-111111111111";
const url = `${origin}/api/admin/operations`;

function request(payload?: unknown, suppliedOrigin: string | null = origin) {
  return new NextRequest(url, payload === undefined ? undefined : {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(suppliedOrigin ? { origin: suppliedOrigin } : {}),
    },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.config.mockReturnValue(config);
  mock.pool.mockReturnValue(db);
  mock.identity.mockImplementation((_request, response) => {
    response.cookies.set("test-session", "updated", { httpOnly: true, secure: true, sameSite: "lax" });
    return Promise.resolve({ status: "authenticated", session });
  });
  mock.menu.mockResolvedValue({ acceptingOrders: false, serviceRevision: 4, drinks: [{ recipeKey: "latte", available: true }] });
  mock.queue.mockResolvedValue({ ok: true, orders: [{ id: orderId, items: [] }] });
});

describe("E5 protected host operations", () => {
  it("does not open a database connection for an unauthorized host", async () => {
    mock.identity.mockResolvedValueOnce({ status: "unauthorized" }).mockResolvedValueOnce({ status: "unauthorized" });
    for (const response of [await GET(request()), await POST(request({ action: "set-service", acceptingOrders: true }))]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ ok: false, code: "HOST_UNAUTHORIZED" });
    }
    expect(mock.pool).not.toHaveBeenCalled();
    expect(mock.queue).not.toHaveBeenCalled();
    expect(mock.service).not.toHaveBeenCalled();
  });

  it("loads private active orders and actual service/menu state using the admin role", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.cookies.get("test-session")?.httpOnly).toBe(true);
    expect(await response.json()).toEqual({
      ok: true, service: { acceptingOrders: false, revision: 4 },
      drinks: [{ recipeKey: "latte", available: true }], orders: [{ id: orderId, items: [] }],
    });
    expect(mock.queue).toHaveBeenCalledWith(db, config, session, { activeOnly: true });
    expect(mock.menu).toHaveBeenCalledWith(db, "coffee_admin_app");
  });

  it("requires the configured origin and bounded, recognized actions before writing", async () => {
    const service = { action: "set-service", acceptingOrders: true };
    expect((await POST(request(service, null))).status).toBe(403);
    expect((await POST(request(service, "https://guest.example.test"))).status).toBe(403);
    expect((await POST(request({ ...service, actor: "host" }))).status).toBe(400);
    expect((await POST(request({ action: "set-drink", recipeKey: "unknown", available: false }))).status).toBe(400);
    expect((await POST(request({ action: "x".repeat(5000) }))).status).toBe(400);
    expect(mock.service).not.toHaveBeenCalled();
    expect(mock.drink).not.toHaveBeenCalled();
  });

  it("sets absolute service and drink availability with the verified host", async () => {
    mock.service.mockResolvedValueOnce({ ok: true, acceptingOrders: true, serviceRevision: 5 });
    mock.drink.mockResolvedValueOnce({ ok: true, recipeKey: "latte", available: false });
    expect(await (await POST(request({ action: "set-service", acceptingOrders: true }))).json()).toEqual({ ok: true });
    expect(await (await POST(request({ action: "set-drink", recipeKey: "latte", available: false }))).json()).toEqual({ ok: true });
    expect(mock.service).toHaveBeenCalledExactlyOnceWith(db, config, session, { acceptingOrders: true });
    expect(mock.drink).toHaveBeenCalledExactlyOnceWith(db, config, session, { recipeKey: "latte", available: false });
  });

  it("returns a stale item transition as a conflict without trusting browser role or state claims", async () => {
    const action = { action: "transition-item", orderId, itemId, expectedFromStatus: "received", toStatus: "preparing" };
    mock.transition.mockResolvedValueOnce({ ok: false, code: "STATE_TRANSITION_CONFLICT", currentStatus: "cancelled" });
    const response = await POST(request(action));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, code: "STATE_TRANSITION_CONFLICT" });
    expect(mock.transition).toHaveBeenCalledExactlyOnceWith(db, config, session, {
      orderId, itemId, expectedFromStatus: "received", toStatus: "preparing",
    });
  });

  it("fails closed without disclosing storage errors", async () => {
    mock.queue.mockRejectedValueOnce(new Error(config.databaseUrl));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"ok":false,"code":"TEMPORARILY_UNAVAILABLE"}');
  });
});

it("keeps refresh cookies on auth unavailability without accessing storage", async () => {
  mock.identity.mockImplementation((_request, response) => {
    response.cookies.set("test-session", "refreshed", { httpOnly: true, secure: true, sameSite: "lax" });
    return Promise.resolve({ status: "unavailable" });
  });

  const mutation = { action: "set-drink", recipeKey: "latte", available: false };
  for (const response of [await GET(request()), await POST(request(mutation))]) {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, code: "TEMPORARILY_UNAVAILABLE" });
    expect(response.cookies.get("test-session")?.value).toBe("refreshed");
  }
  expect(mock.pool).not.toHaveBeenCalled();
  expect(mock.menu).not.toHaveBeenCalled();
  expect(mock.drink).not.toHaveBeenCalled();
});

it("rejects malformed availability instead of coercing it into a write", async () => {
  for (const available of [null, "false", 0]) {
    const response = await POST(request({ action: "set-drink", recipeKey: "latte", available }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, code: "INVALID_REQUEST" });
  }
  expect(mock.drink).not.toHaveBeenCalled();
});

it("issues scoped host realtime credentials with no-store and auth cookie forwarding", async () => {
  const signingKey = { privateKey: "synthetic" };
  const realtimeRequest = () => new NextRequest(`${origin}/api/admin/realtime`);

  mock.identity.mockResolvedValueOnce({ status: "unauthorized" });
  const denied = await GET_REALTIME(realtimeRequest());
  expect(denied.status).toBe(401);
  expect(denied.headers.get("cache-control")).toBe("private, no-store");
  expect(await denied.json()).toEqual({ ok: false, code: "HOST_UNAUTHORIZED" });

  const crossSite = await GET_REALTIME(new NextRequest(`${origin}/api/admin/realtime`, {
    headers: { "sec-fetch-site": "cross-site" },
  }));
  expect(crossSite.status).toBe(403);
  expect(crossSite.headers.get("cache-control")).toBe("private, no-store");
  expect(await crossSite.json()).toEqual({ ok: false, code: "ORIGIN_DENIED" });

  const wrongOrigin = await GET_REALTIME(new NextRequest(`${origin}/api/admin/realtime`, {
    headers: { origin: "https://guest.example.test" },
  }));
  expect(wrongOrigin.status).toBe(403);
  expect(wrongOrigin.headers.get("cache-control")).toBe("private, no-store");
  expect(await wrongOrigin.json()).toEqual({ ok: false, code: "ORIGIN_DENIED" });

  mock.signingConfig.mockReturnValueOnce(null);
  const unconfigured = await GET_REALTIME(realtimeRequest());
  expect(unconfigured.status).toBe(503);
  expect(await unconfigured.json()).toEqual({ ok: false, code: "TEMPORARILY_UNAVAILABLE" });

  const cred = { ok: true, token: "host-jwt", topic: "coffee:host", expiresAt: "2031-05-01T10:05:00.000Z" };
  mock.signingConfig.mockReturnValueOnce(signingKey);
  mock.issueHostCred.mockResolvedValueOnce(cred);
  const ok = await GET_REALTIME(realtimeRequest());
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("private, no-store");
  expect(ok.cookies.get("test-session")?.value).toBe("updated");
  expect(await ok.json()).toEqual(cred);
  expect(mock.issueHostCred).toHaveBeenCalledExactlyOnceWith(db, config, signingKey, session);
});
