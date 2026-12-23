// @vitest-environment node
import { deriveOrderProgress } from "@coffee-please/domain";
import type { GuestOrderView } from "@coffee-please/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as submit } from "../app/api/guest/checkout/[attemptId]/route";
import { POST as prepare } from "../app/api/guest/checkout/[attemptId]/prepare/route";
import { GET as track } from "../app/api/guest/orders/[orderId]/route";
import { GET as orderRealtime } from "../app/api/guest/orders/[orderId]/realtime/route";
import { GET as menu } from "../app/api/guest/menu/route";
import { GET as menuRealtime } from "../app/api/guest/realtime/menu/route";
import { POST as cancel } from "../app/api/guest/orders/[orderId]/items/[itemId]/cancel/route";
import { loadGuestMenu } from "../lib/guest-http";

const server = vi.hoisted(() => ({
  createPgPoolDatabase: vi.fn(),
  getBoundaryStatus: vi.fn(),
  readGuestServerConfig: vi.fn(),
  readRealtimeSigningConfig: vi.fn(),
  issueMenuRealtimeCredential: vi.fn(),
  issueGuestOrderRealtimeCredential: vi.fn(),
  getPublicMenuAvailability: vi.fn(),
  submitGuestOrder: vi.fn(),
  getGuestOrder: vi.fn(),
  cancelGuestOrderItem: vi.fn(),
}));
vi.mock("@coffee-please/server", () => ({
  ...server,
  UUID_PATTERN: /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i,
}));

const origin = "https://coffee.test";
const attemptId = "ae17c183-f29b-4794-8f01-0cdd8ef09640";
const orderId = "ca09fdea-5f1c-416c-8633-fd0703d091f9";
const otherOrderId = "e75318ee-1acf-4325-a385-1da324f8476f";
const itemId = "2b2f8b72-73fb-4a31-b575-9f3dfd615df4";
const attemptPath = `/api/guest/checkout/${attemptId}`;
const orderPath = `/api/guest/orders/${orderId}`;
const cancelPath = `${orderPath}/items/${itemId}/cancel`;
const attemptContext = { params: Promise.resolve({ attemptId }) };
const orderContext = { params: Promise.resolve({ orderId }) };
const cancelContext = { params: Promise.resolve({ orderId, itemId }) };
const order: GuestOrderView = {
  id: orderId,
  createdAt: "2031-05-01T10:01:00.000Z",
  expiresAt: "2031-05-02T10:01:00.000Z",
  revision: 1,
  pickupName: "Guest",
  items: [{
    id: itemId, orderId, position: 1, recipeKey: "espresso",
    customization: { sweetness: "none", ice: "none", extraShot: false },
    status: "received", startedAt: null, readyAt: null, cancelledAt: null,
  }],
  progress: deriveOrderProgress(["received"]),
};
const orderToken = "synthetic-private-order-token";
const config = {
  appOrigin: origin,
  databaseUrl: "//synthetic-db",
  orderTokenSecret: "synthetic-http-config-secret",
};
const db = { withTransaction: vi.fn(), close: vi.fn() };
const payload = { pickupName: order.pickupName, items: order.items.map(({ recipeKey, customization }) => ({ recipeKey, customization })) };

function write(
  path: string,
  body: unknown,
  options: { origin?: string | null; cookie?: string; contentType?: string } = {},
) {
  const headers = new Headers({ "content-type": options.contentType ?? "application/json" });
  if (options.origin !== null) headers.set("origin", options.origin ?? origin);
  if (options.cookie) headers.set("cookie", options.cookie);
  return new NextRequest(origin + path, { method: "POST", headers, body: JSON.stringify(body) });
}

function read(path: string, cookie?: string) {
  return new NextRequest(origin + path, { headers: cookie ? { cookie } : undefined });
}

function cookieHeader(response: Response) {
  const header = response.headers.get("set-cookie");
  expect(header).not.toBeNull();
  return header!;
}

function requestCookie(response: Response): string {
  const header = cookieHeader(response);
  return header.slice(0, header.indexOf(";"));
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ ok: false, code });
  expect(response.headers.get("set-cookie")).toBeNull();
}

describe("guest HTTP boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2031-05-01T10:00:00.000Z"));
    server.getBoundaryStatus.mockReturnValue({ configured: true, missingKeys: [] });
    server.readGuestServerConfig.mockReturnValue(config);
    server.createPgPoolDatabase.mockReturnValue(db);
    server.submitGuestOrder.mockResolvedValue({ ok: true, created: true, orderToken, order });
  });

  afterEach(() => vi.useRealTimers());

  it("requires the exact configured Origin on prepare, submit and cancel", async () => {
    for (const denied of [null, "https://different.test", "https://coffee.test:444"]) {
      await expectError(await prepare(write(`${attemptPath}/prepare`, {}, { origin: denied }), attemptContext), 403, "ORIGIN_DENIED");
      await expectError(await submit(write(attemptPath, payload, { origin: denied }), attemptContext), 403, "ORIGIN_DENIED");
      await expectError(await cancel(write(cancelPath, {}, { origin: denied }), cancelContext), 403, "ORIGIN_DENIED");
    }
    expect(server.submitGuestOrder).not.toHaveBeenCalled();
    expect(server.cancelGuestOrderItem).not.toHaveBeenCalled();
  });

  it("accepts only bounded JSON, including when length is not known up front", async () => {
    await expectError(await prepare(write(`${attemptPath}/prepare`, {}, { contentType: "text/plain" }), attemptContext), 400, "INVALID_REQUEST");
    await expectError(await prepare(write(`${attemptPath}/prepare`, { unexpected: true }), attemptContext), 400, "INVALID_REQUEST");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        controller.enqueue(new TextEncoder().encode(" ".repeat(20_000)));
        controller.enqueue(new TextEncoder().encode("}"));
        controller.close();
      },
    });
    const request = new NextRequest(new Request(origin + `${attemptPath}/prepare`, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: stream, duplex: "half",
    } as RequestInit));
    expect(request.headers.get("content-length")).toBeNull();
    await expectError(await prepare(request, attemptContext), 400, "INVALID_REQUEST");
  });

  it("sets a narrow, host-only, absolute attempt cookie and keeps it on repeat prepare", async () => {
    const response = await prepare(write(`${attemptPath}/prepare`, {}), attemptContext);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(server.createPgPoolDatabase).not.toHaveBeenCalled();
    const cookie = cookieHeader(response);
    expect(cookie).toContain(`Path=${attemptPath};`);
    expect(cookie).toContain("Expires=Fri, 02 May 2031 10:00:00 GMT");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=strict");
    expect(cookie).not.toContain("Domain=");
    vi.setSystemTime(new Date("2031-05-01T12:00:00.000Z"));
    const repeated = await prepare(write(`${attemptPath}/prepare`, {}, { cookie: requestCookie(response) }), attemptContext);
    expect(await repeated.json()).toEqual({ ok: true });
    expect(repeated.headers.get("set-cookie")).toBeNull();
  });

  it("requires a still-valid prepared attempt; never creates one on submit", async () => {
    await expectError(await submit(write(attemptPath, payload), attemptContext), 409, "ATTEMPT_REQUIRED");
    const prepared = await prepare(write(`${attemptPath}/prepare`, {}), attemptContext);
    const cookie = requestCookie(prepared);
    vi.setSystemTime(new Date("2031-05-02T10:00:00.000Z"));
    await expectError(await submit(write(attemptPath, payload, { cookie }), attemptContext), 409, "ATTEMPT_REQUIRED");
    expect(server.submitGuestOrder).not.toHaveBeenCalled();
  });

  it("keeps the same private server submission key on a retry and reissues only order access at its original deadline", async () => {
    const prepared = await prepare(write(`${attemptPath}/prepare`, {}), attemptContext);
    const cookie = requestCookie(prepared);
    const first = await submit(write(attemptPath, payload, { cookie }), attemptContext);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.json()).toEqual({ ok: true, order });
    const accessCookie = cookieHeader(first);
    expect(accessCookie).toContain(`Path=${orderPath};`);
    expect(accessCookie).toContain("Expires=Fri, 02 May 2031 10:01:00 GMT");
    expect(accessCookie).toContain("Secure");
    expect(accessCookie).toContain("HttpOnly");
    expect(accessCookie).toContain("SameSite=strict");
    expect(accessCookie).not.toContain("Domain=");
    expect(accessCookie).not.toContain(cookie.split("=")[0]);

    vi.setSystemTime(new Date("2031-05-01T12:00:00.000Z"));
    server.submitGuestOrder.mockResolvedValueOnce({ ok: true, created: false, orderToken, order });
    const retry = await submit(write(attemptPath, payload, { cookie }), attemptContext);
    expect(await retry.json()).toEqual({ ok: true, order });
    expect(cookieHeader(retry)).toBe(accessCookie);
    expect(server.submitGuestOrder.mock.calls[0]).toEqual(server.submitGuestOrder.mock.calls[1]);
    expect(server.submitGuestOrder.mock.calls[0]?.[2]).toEqual({ ...payload, submissionKey: expect.any(String) });
    expect(server.createPgPoolDatabase).toHaveBeenCalledExactlyOnceWith(config.databaseUrl);
  });

  it("passes Viennese ice cream choices through the checkout boundary", async () => {
    const prepared = await prepare(write(`${attemptPath}/prepare`, {}), attemptContext);
    const options = { cookie: requestCookie(prepared) };
    for (const iceCream of ["chocolate", "vanilla"]) {
      const choice = { pickupName: "Guest", items: [{
        recipeKey: "viennese_coffee",
        customization: { sweetness: "low", ice: "normal", extraShot: false, iceCream },
      }] };
      const response = await submit(write(attemptPath, choice, options), attemptContext);
      expect(response.status).toBe(200);
      expect(server.submitGuestOrder).toHaveBeenLastCalledWith(
        db, config, { ...choice, submissionKey: expect.any(String) },
      );
    }
  });

  it("returns business conflicts without access cookies or internal error details", async () => {
    const prepared = await prepare(write(`${attemptPath}/prepare`, {}), attemptContext);
    const options = { cookie: requestCookie(prepared) };
    server.submitGuestOrder.mockResolvedValueOnce({ ok: false, code: "SERVICE_CLOSED", reason: "private detail" });
    await expectError(await submit(write(attemptPath, payload, options), attemptContext), 409, "SERVICE_CLOSED");
    server.submitGuestOrder.mockResolvedValueOnce({ ok: false, code: "DRINKS_UNAVAILABLE", unavailableRecipeKeys: ["espresso"] });
    const unavailable = await submit(write(attemptPath, payload, options), attemptContext);
    expect(unavailable.status).toBe(409);
    expect(unavailable.headers.get("set-cookie")).toBeNull();
    expect(await unavailable.json()).toEqual({ ok: false, code: "DRINKS_UNAVAILABLE", unavailableRecipeKeys: ["espresso"] });
    server.submitGuestOrder.mockRejectedValueOnce(new Error(config.orderTokenSecret));
    await expectError(await submit(write(attemptPath, payload, options), attemptContext), 503, "TEMPORARILY_UNAVAILABLE");
  });

  it("refreshes and cancels with only the requested order's private cookie", async () => {
    const prepared = await prepare(write(`${attemptPath}/prepare`, {}), attemptContext);
    const placed = await submit(write(attemptPath, payload, { cookie: requestCookie(prepared) }), attemptContext);
    const cookie = requestCookie(placed);
    await expectError(await track(read(orderPath), orderContext), 404, "GUEST_ACCESS_DENIED");
    await expectError(await track(read(`/api/guest/orders/${otherOrderId}`, cookie), { params: Promise.resolve({ orderId: otherOrderId }) }), 404, "GUEST_ACCESS_DENIED");
    expect(server.getGuestOrder).not.toHaveBeenCalled();

    server.getGuestOrder.mockResolvedValueOnce({ ok: false, code: "GUEST_ACCESS_DENIED" });
    await expectError(await track(read(orderPath, cookie), orderContext), 404, "GUEST_ACCESS_DENIED");
    server.getGuestOrder.mockResolvedValueOnce({ ok: true, order });
    const refreshed = await track(read(orderPath, cookie), orderContext);
    expect(refreshed.headers.get("cache-control")).toBe("private, no-store");
    expect(await refreshed.json()).toEqual({ ok: true, order });
    expect(server.getGuestOrder).toHaveBeenLastCalledWith(db, config, { orderId, orderToken });

    await expectError(await cancel(write(cancelPath, {}), cancelContext), 404, "GUEST_ACCESS_DENIED");
    server.cancelGuestOrderItem.mockResolvedValueOnce({ ok: false, code: "GUEST_ACCESS_DENIED" });
    await expectError(await cancel(write(cancelPath, {}, { cookie }), cancelContext), 404, "GUEST_ACCESS_DENIED");
    server.cancelGuestOrderItem.mockResolvedValueOnce({ ok: false, code: "STATE_TRANSITION_CONFLICT", currentStatus: "preparing", order });
    const conflict = await cancel(write(cancelPath, {}, { cookie }), cancelContext);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ ok: false, code: "STATE_TRANSITION_CONFLICT", order });
    const cancelledOrder: GuestOrderView = {
      ...order,
      revision: 2,
      items: order.items.map((item) => ({ ...item, status: "cancelled", cancelledAt: "2031-05-01T10:02:00.000Z" })),
      progress: deriveOrderProgress(["cancelled"]),
    };
    server.cancelGuestOrderItem.mockResolvedValueOnce({ ok: true, cancelledItemId: itemId, order: cancelledOrder });
    const cancelled = await cancel(write(cancelPath, {}, { cookie }), cancelContext);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ ok: true, order: cancelledOrder });
    expect(server.cancelGuestOrderItem).toHaveBeenLastCalledWith(db, config, { orderId, itemId, orderToken });
  });

  it("fails closed on missing config or unavailable menu data", async () => {
    server.getBoundaryStatus.mockReturnValueOnce({ configured: false, missingKeys: ["GUEST_APP_ORIGIN", "GUEST_DATABASE_URL", "GUEST_ORDER_TOKEN_SECRET"] });
    expect(await loadGuestMenu()).toEqual({ status: "unconfigured" });
    server.readGuestServerConfig.mockImplementationOnce(() => { throw new Error(config.databaseUrl); });
    await expectError(await prepare(write(`${attemptPath}/prepare`, {}), attemptContext), 503, "TEMPORARILY_UNAVAILABLE");
    server.getPublicMenuAvailability.mockRejectedValueOnce(new Error(config.databaseUrl));
    expect(await loadGuestMenu()).toEqual({ status: "unavailable" });
    const availability = { acceptingOrders: false, serviceRevision: 2, drinks: [{ recipeKey: "espresso", available: false }] };
    server.getPublicMenuAvailability.mockResolvedValueOnce(availability);
    expect(await loadGuestMenu()).toEqual({ status: "ready", availability });
    expect(server.getPublicMenuAvailability).toHaveBeenLastCalledWith(db, "coffee_guest_app");
  });

  it("serves non-cacheable menu snapshots and scoped guest realtime credentials", async () => {
    const signingConfig = { privateKey: "synthetic-key" };
    const availability = { acceptingOrders: true, serviceRevision: 3, drinks: [{ recipeKey: "latte", available: true }] };
    server.getPublicMenuAvailability.mockResolvedValueOnce(availability);
    const menuRes = await menu();
    expect(menuRes.status).toBe(200);
    expect(menuRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await menuRes.json()).toEqual({ ok: true, ...availability });

    server.getPublicMenuAvailability.mockRejectedValueOnce(new Error("boom"));
    await expectError(await menu(), 503, "TEMPORARILY_UNAVAILABLE");

    // Cross-site fetch denied for menu credential
    const crossSite = new NextRequest(`${origin}/api/guest/realtime/menu`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    await expectError(await menuRealtime(crossSite), 403, "ORIGIN_DENIED");

    // Missing signing config returns 503
    server.readRealtimeSigningConfig.mockReturnValueOnce(null);
    await expectError(await menuRealtime(read("/api/guest/realtime/menu")), 503, "TEMPORARILY_UNAVAILABLE");

    // Valid menu credential
    const menuCred = { ok: true, token: "menu-jwt", topic: "coffee:menu", expiresAt: "2031-05-01T10:05:00.000Z" };
    server.readRealtimeSigningConfig.mockReturnValueOnce(signingConfig);
    server.issueMenuRealtimeCredential.mockReturnValueOnce(menuCred);
    const menuCredRes = await menuRealtime(read("/api/guest/realtime/menu"));
    expect(menuCredRes.status).toBe(200);
    expect(menuCredRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await menuCredRes.json()).toEqual(menuCred);

    // Order realtime credential requires matching order cookie
    await expectError(await orderRealtime(read(`${orderPath}/realtime`), orderContext), 404, "GUEST_ACCESS_DENIED");
    const prepared = await prepare(write(`${attemptPath}/prepare`, {}), attemptContext);
    const placed = await submit(write(attemptPath, payload, { cookie: requestCookie(prepared) }), attemptContext);
    const cookie = requestCookie(placed);

    server.readRealtimeSigningConfig.mockReturnValueOnce(signingConfig);
    server.issueGuestOrderRealtimeCredential.mockResolvedValueOnce({ ok: false, code: "GUEST_ACCESS_DENIED" });
    await expectError(await orderRealtime(read(`${orderPath}/realtime`, cookie), orderContext), 404, "GUEST_ACCESS_DENIED");

    const orderCred = {
      ok: true,
      token: "order-jwt",
      topic: `coffee:order:${orderId}`,
      expiresAt: "2031-05-01T10:05:00.000Z",
    };
    server.readRealtimeSigningConfig.mockReturnValueOnce(signingConfig);
    server.issueGuestOrderRealtimeCredential.mockResolvedValueOnce(orderCred);
    const orderCredRes = await orderRealtime(read(`${orderPath}/realtime`, cookie), orderContext);
    expect(orderCredRes.status).toBe(200);
    expect(orderCredRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await orderCredRes.json()).toEqual(orderCred);
    expect(server.issueGuestOrderRealtimeCredential).toHaveBeenLastCalledWith(db, config, signingConfig, {
      orderId,
      orderToken,
    });
  });
});
