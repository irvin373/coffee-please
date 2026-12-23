import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { GUEST_ACCESS_TTL_MS } from "@coffee-please/domain";
import {
  UUID_PATTERN,
  cancelGuestOrderItem,
  createPgPoolDatabase,
  getBoundaryStatus,
  getGuestOrder,
  getPublicMenuAvailability,
  issueGuestOrderRealtimeCredential,
  issueMenuRealtimeCredential,
  readGuestServerConfig,
  readPublicBrowserConfig,
  readRealtimeSigningConfig,
  submitGuestOrder,
  type GuestServerConfig,
  type GuestSubmitOrderInput,
  type PublicMenuAvailability,
  type SqlDatabase,
} from "@coffee-please/server";
import { NextResponse, type NextRequest } from "next/server";

const MAX_JSON_BYTES = 16 * 1024;
const PRIVATE_HEADERS = { "Cache-Control": "private, no-store" };
const AUTH_COOKIE = { httpOnly: true, secure: true, sameSite: "strict" } as const;
const ATTEMPT_COOKIE_PATTERN = /^(\d{13})\.([A-Za-z0-9_-]{43})\.([a-f0-9]{64})$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

let database: SqlDatabase | undefined;

function isLocalDevelopmentTier(): boolean {
  const vercelEnv = process.env.VERCEL_ENV?.trim();
  return !vercelEnv || vercelEnv === "development";
}

function readConfig(): GuestServerConfig {
  const config = readGuestServerConfig(process.env);
  let url: URL;
  try {
    url = new URL(config.appOrigin);
  } catch {
    throw new Error("Invalid guest server configuration.");
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  const validProtocol = loopback
    ? isLocalDevelopmentTier() && (url.protocol === "http:" || url.protocol === "https:")
    : url.protocol === "https:";
  if (!validProtocol || url.origin !== config.appOrigin || config.orderTokenSecret.length < 16) {
    throw new Error("Invalid guest server configuration.");
  }
  return config;
}

function getDatabase(config: GuestServerConfig): SqlDatabase {
  return database ??= createPgPoolDatabase(config.databaseUrl);
}

export type GuestMenuLoad =
  | { status: "ready"; availability: PublicMenuAvailability }
  | { status: "unconfigured" }
  | { status: "unavailable" };

export async function loadGuestMenu(): Promise<GuestMenuLoad> {
  try {
    const boundary = getBoundaryStatus("guest", process.env);
    if (!boundary.configured) {
      const canPreviewUnconfigured =
        isLocalDevelopmentTier() &&
        boundary.missingKeys.length === 3 &&
        (!boundary.issues || boundary.issues.length === 0);
      return { status: canPreviewUnconfigured ? "unconfigured" : "unavailable" };
    }
    const config = readConfig();
    const availability = await getPublicMenuAvailability(getDatabase(config), "coffee_guest_app");
    return { status: "ready", availability };
  } catch {
    return { status: "unavailable" };
  }
}

function json(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_HEADERS });
}

function fail(code: string, status: number) {
  return json({ ok: false, code }, status);
}

function unavailable() {
  return fail("TEMPORARILY_UNAVAILABLE", 503);
}

function inaccessibleOrder() {
  return fail("GUEST_ACCESS_DENIED", 404);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readSmallJson(request: NextRequest): Promise<Record<string, unknown> | null> {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const length = request.headers.get("content-length");
  if (contentType !== "application/json" || !request.body ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_JSON_BYTES))) {
    return null;
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_JSON_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    const parsed: unknown = JSON.parse(text + decoder.decode());
    return isRecord(parsed) ? parsed : null;
  } catch {
    void reader.cancel().catch(() => undefined);
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function write(
  request: NextRequest,
  action: (config: GuestServerConfig, body: Record<string, unknown>) => Response | Promise<Response>,
): Promise<Response> {
  try {
    const config = readConfig();
    if (request.headers.get("origin") !== config.appOrigin) {
      return fail("ORIGIN_DENIED", 403);
    }
    const body = await readSmallJson(request);
    return body ? await action(config, body) : fail("INVALID_REQUEST", 400);
  } catch {
    return unavailable();
  }
}

function attemptCookieName(attemptId: string) {
  return `__Secure-coffee-attempt-${attemptId}`;
}

function orderCookieName(orderId: string) {
  return `__Secure-coffee-order-${orderId}`;
}

function signAttempt(config: GuestServerConfig, attemptId: string, deadline: string, secret: string) {
  return createHmac("sha256", config.orderTokenSecret)
    .update(`coffee-please:guest-http-attempt:v1:${attemptId}:${deadline}:${secret}`)
    .digest();
}

function readAttempt(request: NextRequest, config: GuestServerConfig, attemptId: string) {
  const cookie = request.cookies.get(attemptCookieName(attemptId))?.value ?? "";
  const [, deadline, secret, signature] = ATTEMPT_COOKIE_PATTERN.exec(cookie) ?? [];
  if (!deadline || !secret || !signature || Number(deadline) <= Date.now()) return null;
  return timingSafeEqual(
    signAttempt(config, attemptId, deadline, secret),
    Buffer.from(signature, "hex"),
  ) ? secret : null;
}

export function prepareGuestCheckout(request: NextRequest, attemptId: string) {
  return write(request, (config, body) => {
    if (!UUID_PATTERN.test(attemptId) || Object.keys(body).length !== 0) {
      return fail("INVALID_REQUEST", 400);
    }

    const response = json({ ok: true });
    if (!readAttempt(request, config, attemptId)) {
      const secret = randomBytes(32).toString("base64url");
      const deadline = Date.now() + GUEST_ACCESS_TTL_MS;
      const signature = signAttempt(config, attemptId, String(deadline), secret).toString("hex");
      response.cookies.set(attemptCookieName(attemptId), `${deadline}.${secret}.${signature}`, {
        ...AUTH_COOKIE,
        path: `/api/guest/checkout/${attemptId}`,
        expires: new Date(deadline),
      });
    }
    return response;
  });
}

function parseCheckout(body: Record<string, unknown>): Omit<GuestSubmitOrderInput, "submissionKey"> | null {
  if (Object.keys(body).length !== 2 || typeof body.pickupName !== "string" || !Array.isArray(body.items)) {
    return null;
  }
  const items: unknown[] = body.items;
  if (!items.every((item) =>
    isRecord(item) && Object.keys(item).length === 2 && typeof item.recipeKey === "string" &&
    isRecord(item.customization) &&
    (Object.keys(item.customization).length === 3 ||
      (Object.keys(item.customization).length === 4 &&
       (item.customization.iceCream === "vanilla" || item.customization.iceCream === "chocolate"))) &&
    typeof item.customization.sweetness === "string" && typeof item.customization.ice === "string" &&
    typeof item.customization.extraShot === "boolean"
  )) {
    return null;
  }
  // E3 validates the recipe keys and customization values after this structural check.
  return { pickupName: body.pickupName, items: items as GuestSubmitOrderInput["items"] };
}

export function submitGuestCheckout(request: NextRequest, attemptId: string) {
  return write(request, async (config, body) => {
    if (!UUID_PATTERN.test(attemptId)) return fail("INVALID_REQUEST", 400);
    const input = parseCheckout(body);
    if (!input) return fail("INVALID_REQUEST", 400);
    const submissionKey = readAttempt(request, config, attemptId);
    if (!submissionKey) return fail("ATTEMPT_REQUIRED", 409);

    const result = await submitGuestOrder(getDatabase(config), config, { ...input, submissionKey });
    if (!result.ok) {
      if (result.code === "DRINKS_UNAVAILABLE") {
        return json({ ok: false, code: result.code, unavailableRecipeKeys: result.unavailableRecipeKeys }, 409);
      }
      switch (result.code) {
        case "SERVICE_CLOSED":
        case "SUBMISSION_PAYLOAD_CONFLICT":
        case "ORDER_ACCESS_EXPIRED":
        case "ORDER_ACCESS_REVOKED":
          return fail(result.code, 409);
        default:
          return fail(result.code, 400);
      }
    }

    const { order, orderToken } = result;
    const response = json({ ok: true, order });
    // Keep the attempt credential for a retry if the browser did not receive this response.
    response.cookies.set(orderCookieName(order.id), orderToken, {
      ...AUTH_COOKIE,
      path: `/api/guest/orders/${order.id}`,
      expires: new Date(order.expiresAt),
    });
    return response;
  });
}

export async function trackGuestOrder(request: NextRequest, orderId: string) {
  if (!UUID_PATTERN.test(orderId)) return inaccessibleOrder();
  const orderToken = request.cookies.get(orderCookieName(orderId))?.value;
  if (!orderToken) return inaccessibleOrder();
  try {
    const config = readConfig();
    const result = await getGuestOrder(getDatabase(config), config, { orderId, orderToken });
    return result.ok ? json({ ok: true, order: result.order }) : inaccessibleOrder();
  } catch {
    return unavailable();
  }
}

export async function readGuestMenuSnapshot() {
  try {
    const config = readConfig();
    const availability = await getPublicMenuAvailability(getDatabase(config), "coffee_guest_app");
    return json({ ok: true, ...availability });
  } catch {
    return unavailable();
  }
}

export function readGuestRealtimePublicConfig() {
  try {
    const publicConfig = readPublicBrowserConfig(process.env);
    const signingConfig = readRealtimeSigningConfig(process.env);
    if (!publicConfig.supabaseUrl || !publicConfig.supabasePublishableKey || !signingConfig) {
      return undefined;
    }
    return {
      supabaseUrl: publicConfig.supabaseUrl,
      supabasePublishableKey: publicConfig.supabasePublishableKey,
    };
  } catch {
    return undefined;
  }
}

function isSameOriginRead(request: NextRequest, appOrigin: string): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site") {
    return false;
  }
  const origin = request.headers.get("origin");
  return origin === null || origin === appOrigin;
}

export async function issueGuestMenuRealtime(request: NextRequest) {
  try {
    const config = readConfig();
    if (!isSameOriginRead(request, config.appOrigin)) {
      return fail("ORIGIN_DENIED", 403);
    }
    const signingConfig = readRealtimeSigningConfig(process.env);
    if (!signingConfig) {
      return unavailable();
    }
    return json(issueMenuRealtimeCredential(signingConfig));
  } catch {
    return unavailable();
  }
}

export async function issueGuestOrderRealtime(request: NextRequest, orderId: string) {
  try {
    const config = readConfig();
    if (!isSameOriginRead(request, config.appOrigin)) {
      return fail("ORIGIN_DENIED", 403);
    }
    if (!UUID_PATTERN.test(orderId)) return inaccessibleOrder();
    const orderToken = request.cookies.get(orderCookieName(orderId))?.value;
    if (!orderToken) return inaccessibleOrder();
    const signingConfig = readRealtimeSigningConfig(process.env);
    if (!signingConfig) {
      return unavailable();
    }
    const result = await issueGuestOrderRealtimeCredential(
      getDatabase(config),
      config,
      signingConfig,
      { orderId, orderToken },
    );
    return result.ok ? json(result) : inaccessibleOrder();
  } catch {
    return unavailable();
  }
}

export function cancelGuestItem(request: NextRequest, orderId: string, itemId: string) {
  return write(request, async (config, body) => {
    if (Object.keys(body).length !== 0) return fail("INVALID_REQUEST", 400);
    if (!UUID_PATTERN.test(orderId) || !UUID_PATTERN.test(itemId)) return inaccessibleOrder();
    const orderToken = request.cookies.get(orderCookieName(orderId))?.value;
    if (!orderToken) return inaccessibleOrder();

    const result = await cancelGuestOrderItem(getDatabase(config), config, { orderId, itemId, orderToken });
    if (result.ok) return json({ ok: true, order: result.order });
    if (result.code === "STATE_TRANSITION_CONFLICT") {
      return json({ ok: false, code: result.code, order: result.order }, 409);
    }
    if (result.code === "ORDER_ITEM_NOT_FOUND") return fail(result.code, 404);
    return inaccessibleOrder();
  });
}
