import { DRINK_KEYS, ORDER_ITEM_STATUSES, type DrinkKey, type OrderItemStatus } from "@coffee-please/domain";
import {
  UUID_PATTERN,
  createPgPoolDatabase,
  getPublicMenuAvailability,
  issueHostRealtimeCredential,
  listHostOrders,
  readAdminServerConfig,
  readHostReporting,
  readRealtimeSigningConfig,
  setDrinkAvailability,
  setServiceAcceptingOrders,
  transitionHostOrderItem,
  type SqlDatabase,
} from "@coffee-please/server";
import { NextResponse, type NextRequest } from "next/server";
import { readAdminHost } from "./admin-auth";
import { readAdminOrigin } from "./admin-origin";

const MAX_BODY_BYTES = 4 * 1024;
let database: SqlDatabase | undefined;

type Action =
  | { action: "set-service"; acceptingOrders: boolean }
  | { action: "set-drink"; recipeKey: DrinkKey; available: boolean }
  | {
      action: "transition-item";
      orderId: string;
      itemId: string;
      expectedFromStatus: OrderItemStatus;
      toStatus: OrderItemStatus;
    };

async function readBoundedAction(request: NextRequest): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const length = request.headers.get("content-length");
  if (contentType !== "application/json" || !request.body ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES))) {
    return null;
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function includes<T extends string>(values: readonly T[], input: unknown): input is T {
  return typeof input === "string" && values.some((value) => value === input);
}

function parseAction(input: unknown): Action | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const fields = input as Record<string, unknown>;
  const count = Object.keys(fields).length;
  switch (fields.action) {
    case "set-service":
      return count === 2 && typeof fields.acceptingOrders === "boolean"
        ? { action: fields.action, acceptingOrders: fields.acceptingOrders }
        : null;
    case "set-drink":
      return count === 3 && includes(DRINK_KEYS, fields.recipeKey) && typeof fields.available === "boolean"
        ? { action: fields.action, recipeKey: fields.recipeKey, available: fields.available }
        : null;
    case "transition-item":
      return count === 5 &&
        typeof fields.orderId === "string" && UUID_PATTERN.test(fields.orderId) &&
        typeof fields.itemId === "string" && UUID_PATTERN.test(fields.itemId) &&
        includes(ORDER_ITEM_STATUSES, fields.expectedFromStatus) &&
        includes(ORDER_ITEM_STATUSES, fields.toStatus)
        ? {
            action: fields.action,
            orderId: fields.orderId,
            itemId: fields.itemId,
            expectedFromStatus: fields.expectedFromStatus,
            toStatus: fields.toStatus,
          }
        : null;
    default:
      return null;
  }
}

export async function serveAdminOperations(request: NextRequest) {
  const authResponse = new NextResponse();
  const reply = (payload: object, status = 200) => {
    const response = NextResponse.json(payload, { status, headers: { "Cache-Control": "private, no-store" } });
    for (const cookie of authResponse.cookies.getAll()) response.cookies.set(cookie);
    return response;
  };
  const fail = (code: string, status: number) => reply({ ok: false, code }, status);

  try {
    const config = readAdminServerConfig(process.env);
    const origin = readAdminOrigin(config.appOrigin).origin;
    if (request.method === "POST" && request.headers.get("origin") !== origin) return fail("ORIGIN_DENIED", 403);
    const host = await readAdminHost(request, authResponse);
    if (host.status === "unauthorized") return fail("HOST_UNAUTHORIZED", 401);
    if (host.status === "unavailable") return fail("TEMPORARILY_UNAVAILABLE", 503);

    if (request.method === "GET") {
      const db = database ??= createPgPoolDatabase(config.databaseUrl);
      const queue = await listHostOrders(db, config, host.session, { activeOnly: true });
      if (!queue.ok) return fail(queue.code, 401);
      const menu = await getPublicMenuAvailability(db, "coffee_admin_app");
      return reply({
        ok: true,
        service: { acceptingOrders: menu.acceptingOrders, revision: menu.serviceRevision },
        drinks: menu.drinks,
        orders: queue.orders,
      });
    }

    const operation = parseAction(await readBoundedAction(request));
    if (!operation) return fail("INVALID_REQUEST", 400);
    const db = database ??= createPgPoolDatabase(config.databaseUrl);
    let result;
    if (operation.action === "set-service") {
      result = await setServiceAcceptingOrders(db, config, host.session, { acceptingOrders: operation.acceptingOrders });
    } else if (operation.action === "set-drink") {
      result = await setDrinkAvailability(db, config, host.session, { recipeKey: operation.recipeKey, available: operation.available });
    } else {
      const { orderId, itemId, expectedFromStatus, toStatus } = operation;
      result = await transitionHostOrderItem(db, config, host.session, { orderId, itemId, expectedFromStatus, toStatus });
    }
    if (result.ok) return reply({ ok: true });
    switch (result.code) {
      case "HOST_UNAUTHORIZED":
        return fail(result.code, 401);
      case "STATE_TRANSITION_CONFLICT":
        return fail(result.code, 409);
      case "ORDER_NOT_FOUND":
      case "ORDER_ITEM_NOT_FOUND":
        return fail(result.code, 404);
      default:
        return fail(result.code, 400);
    }
  } catch {
    return fail("TEMPORARILY_UNAVAILABLE", 503);
  }
}

export async function serveAdminRealtime(request: NextRequest) {
  const authResponse = new NextResponse();
  const reply = (payload: object, status = 200) => {
    const response = NextResponse.json(payload, { status, headers: { "Cache-Control": "private, no-store" } });
    for (const cookie of authResponse.cookies.getAll()) response.cookies.set(cookie);
    return response;
  };
  const fail = (code: string, status: number) => reply({ ok: false, code }, status);

  try {
    const config = readAdminServerConfig(process.env);
    const origin = readAdminOrigin(config.appOrigin).origin;
    const requestOrigin = request.headers.get("origin");
    if (
      request.headers.get("sec-fetch-site") === "cross-site" ||
      (requestOrigin !== null && requestOrigin !== origin)
    ) {
      return fail("ORIGIN_DENIED", 403);
    }
    const host = await readAdminHost(request, authResponse);
    if (host.status === "unauthorized") return fail("HOST_UNAUTHORIZED", 401);
    if (host.status === "unavailable") return fail("TEMPORARILY_UNAVAILABLE", 503);

    const signingConfig = readRealtimeSigningConfig(process.env);
    if (!signingConfig) return fail("TEMPORARILY_UNAVAILABLE", 503);

    const db = database ??= createPgPoolDatabase(config.databaseUrl);
    const credential = await issueHostRealtimeCredential(db, config, signingConfig, host.session);
    return credential.ok ? reply(credential) : fail(credential.code, 401);
  } catch {
    return fail("TEMPORARILY_UNAVAILABLE", 503);
  }
}

export async function serveAdminReporting(request: NextRequest) {
  const authResponse = new NextResponse();
  const reply = (payload: object, status: number) => {
    const response = NextResponse.json(payload, {
      status,
      headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
    });
    for (const cookie of authResponse.cookies.getAll()) response.cookies.set(cookie);
    return response;
  };
  const fail = (code: string, status: number) => reply({ ok: false, code }, status);

  try {
    const config = readAdminServerConfig(process.env);
    const host = await readAdminHost(request, authResponse);
    if (host.status === "unauthorized") return fail("HOST_UNAUTHORIZED", 401);
    if (host.status === "unavailable") return fail("TEMPORARILY_UNAVAILABLE", 503);

    const params = request.nextUrl.searchParams;
    const [from] = params.getAll("from");
    const [through] = params.getAll("through");
    if (!from || !through || params.size !== 2) return fail("INVALID_REPORT_RANGE", 400);

    const db = database ??= createPgPoolDatabase(config.databaseUrl);
    const result = await readHostReporting(db, config, host.session, { from, through });
    if (!result.ok) return fail(result.code, result.code === "HOST_UNAUTHORIZED" ? 401 : 400);
    return reply(result, 200);
  } catch {
    return fail("TEMPORARILY_UNAVAILABLE", 503);
  }
}
