import { RealtimeClient } from "@supabase/realtime-js";
import { expect, test } from "@playwright/test";

test.skip(
  process.env.E8_RELEASE_READINESS !== "1",
  "Run with the disposable E8 release readiness fixture (node scripts/verify-e8-release-readiness.mjs)",
);

async function controlPost(controlUrl: string, path: string, body: Record<string, unknown>) {
  const response = await fetch(`${controlUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

async function installAudioCounter(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const win = window as unknown as { __cpCueCount: number; AudioContext: unknown };
    win.__cpCueCount = 0;
    win.AudioContext = class FakeAudioContext {
      state = "running";
      currentTime = 0;
      destination = {};
      async resume() {}
      async close() {}
      createGain() {
        return {
          gain: {
            setValueAtTime() {},
            exponentialRampToValueAtTime() {},
          },
          connect() {},
        };
      }
      createOscillator() {
        return {
          type: "sine",
          frequency: { value: 0 },
          onended: null as null | (() => void),
          connect() {},
          start() {
            win.__cpCueCount += 1;
          },
          stop() {
            if (this.onended) setTimeout(this.onended, 0);
          },
        };
      }
    };
  });
}

async function installBlockedAudio(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const win = window as unknown as { AudioContext: unknown };
    win.AudioContext = class BlockedAudioContext {
      constructor() {
        throw new DOMException("Autoplay blocked", "NotAllowedError");
      }
    };
  });
}

async function joinWithToken(
  supabaseUrl: string,
  publishableKey: string,
  topic: string,
  token: string,
) {
  const client = new RealtimeClient(`${supabaseUrl}/realtime/v1`, {
    params: { apikey: publishableKey },
    timeout: 12_000,
    transport: WebSocket,
  });
  await client.setAuth(token);
  const channel = client.channel(topic, {
    config: {
      private: true,
      broadcast: { ack: false, self: false },
      presence: { enabled: false },
    },
  });
  const outcome = await new Promise<{ status: string; errorMessage: string }>((resolve) => {
    let settled = false;
    channel.subscribe((nextStatus, err) => {
      if (
        !settled &&
        (nextStatus === "SUBSCRIBED" ||
          nextStatus === "CHANNEL_ERROR" ||
          nextStatus === "TIMED_OUT")
      ) {
        settled = true;
        resolve({ status: nextStatus, errorMessage: err?.message ?? "" });
      }
    });
  });
  return { client, channel, status: outcome.status, errorMessage: outcome.errorMessage };
}

test("proves preview-vs-production isolation and completes a customized two-drink E1-E7 synthetic journey", async ({
  browser,
}) => {
  test.setTimeout(150_000);

  const devGuestUrl = process.env.E8_DEV_GUEST_URL!;
  const devAdminUrl = process.env.E8_DEV_ADMIN_URL!;
  const devSupabaseUrl = process.env.E8_DEV_SUPABASE_URL!;
  const devPublishableKey = process.env.E8_DEV_PUBLISHABLE_KEY!;
  const devControlUrl = process.env.E8_DEV_CONTROL_URL!;

  const prodGuestUrl = process.env.E8_PROD_GUEST_URL!;
  const prodAdminUrl = process.env.E8_PROD_ADMIN_URL!;
  const prodSupabaseUrl = process.env.E8_PROD_SUPABASE_URL!;
  const prodPublishableKey = process.env.E8_PROD_PUBLISHABLE_KEY!;
  const prodControlUrl = process.env.E8_PROD_CONTROL_URL!;

  expect(devGuestUrl).toBeTruthy();
  expect(prodGuestUrl).toBeTruthy();

  const devHostContext = await browser.newContext();
  const devGuestAContext = await browser.newContext();
  const devGuestBContext = await browser.newContext();
  const prodWrongHostContext = await browser.newContext();

  const syntheticPickupName = 'Lucía "Preview"';

  try {
    // 1. Authorized Development/Preview host signs in via Google OAuth PKCE; Guest A observes live service & availability.
    const devHost = await devHostContext.newPage();
    await installAudioCounter(devHost);
    await devHost.goto(devAdminUrl);
    await devHost.getByRole("button", { name: "Iniciar sesión con Google" }).click();
    await devHost.getByRole("link", { name: "Owner test account" }).click();
    await expect(devHost.getByRole("button", { name: "Abrir servicio" })).toBeVisible();

    const devGuestA = await devGuestAContext.newPage();
    await installAudioCounter(devGuestA);
    await devGuestA.goto(devGuestUrl);
    await expect(devGuestA.getByText("Servicio cerrado", { exact: true })).toBeVisible();

    await devHost.getByRole("button", { name: "Abrir servicio" }).click();
    await expect(devHost.getByText("Servicio abierto", { exact: true })).toBeVisible();
    await expect(devGuestA.getByText("Servicio abierto", { exact: true })).toBeVisible({
      timeout: 10_000,
    });

    const capuchinoToggle = devHost.getByRole("button", { name: "Disponibilidad de Capuchino" });
    await capuchinoToggle.click();
    await expect(capuchinoToggle).toHaveAttribute("aria-pressed", "false");
    await devGuestA.getByRole("button", { name: /^Capuchino/ }).click();
    await expect(devGuestA.getByRole("button", { name: /^No disponible$/ })).toBeDisabled({
      timeout: 10_000,
    });

    await capuchinoToggle.click();
    await expect(capuchinoToggle).toHaveAttribute("aria-pressed", "true");
    await expect(devGuestA.getByRole("button", { name: /^Agregar al pedido$/ })).toBeEnabled({
      timeout: 10_000,
    });

    // 2. Guest A customizes TWO distinct drinks (hot Capuchino + cold sparkling Cold Brew) in the Spanish menu & animated cup cart.
    // Drink 1: Capuchino, Alto dulzor, Shot extra (coffee layer lifts from 30% -> 40%)
    await devGuestA
      .getByRole("group", { name: "Dulzor" })
      .getByText("Alto", { exact: true })
      .click();
    await devGuestA.getByText("Shot extra", { exact: true }).click();
    await expect(
      devGuestA.locator('[data-cup-stage="hero"] [data-cup-layer="coffee"]'),
    ).toHaveAttribute("data-level", "40");
    await devGuestA.getByRole("button", { name: "Agregar al pedido" }).click();
    await expect(devGuestA.getByRole("heading", { level: 1, name: "Tu pedido" })).toBeVisible();

    // Drink 2: Frío -> Cold Brew con agua con gas, Medio dulzor, Extra hielo (18 bubbles, 6 ice cubes)
    await devGuestA.getByRole("button", { name: "Agregar otra bebida" }).click();
    await devGuestA.getByText("Frío", { exact: true }).click();
    await devGuestA.getByRole("button", { name: "Cold Brew con agua con gas" }).click();
    await expect(
      devGuestA.locator('[data-cup-stage="hero"] [data-cup-bubble]'),
    ).toHaveCount(18);
    await devGuestA
      .getByRole("group", { name: "Dulzor" })
      .getByText("Medio", { exact: true })
      .click();
    await devGuestA
      .getByRole("group", { name: "Hielo" })
      .getByText("Extra", { exact: true })
      .click();
    await expect(
      devGuestA.locator('[data-cup-stage="hero"] [data-ice-cube]'),
    ).toHaveCount(6);
    await devGuestA.getByRole("button", { name: "Agregar al pedido" }).click();

    const cartItem0Text = (await devGuestA.getByTestId("cart-item-0").textContent()) ?? "";
    const cartItem1Text = (await devGuestA.getByTestId("cart-item-1").textContent()) ?? "";
    expect(cartItem0Text).toContain("Capuchino");
    expect(cartItem0Text).toContain("Shot extra");
    expect(cartItem1Text).toContain("Cold Brew con agua con gas");
    const cartSummariesDistinct = cartItem0Text !== cartItem1Text;
    expect(cartSummariesDistinct).toBe(true);

    // Submit checkout on Development/Preview
    await devGuestA.getByRole("textbox", { name: /Nombre para retirar/ }).fill(syntheticPickupName);
    await devGuestA.getByRole("button", { name: "Confirmar pedido" }).click();
    await expect(devGuestA.getByRole("heading", { name: "Estado de tu pedido" })).toBeVisible();
    await expect(devGuestA).toHaveURL(/\/\?pedido=[\da-f-]{36}$/i);
    const orderA = new URL(devGuestA.url()).searchParams.get("pedido")!;

    await expect(devHost.getByText(`Pedido de ${syntheticPickupName}`)).toBeVisible({
      timeout: 10_000,
    });
    await expect(devHost.getByTestId("host-new-order-alert")).toBeVisible({ timeout: 10_000 });

    // 3. Preview-vs-Production Isolation Verification:
    // 3a. Preview order appears ONLY in Development DB; Production DB has 0 orders, 0 pickup names, 0 active queue items.
    const devCountsAfterCheckout = await controlPost(devControlUrl, "/db-counts", {});
    const prodCountsAfterCheckout = await controlPost(prodControlUrl, "/db-counts", {});
    expect(devCountsAfterCheckout.orders).toBe(1);
    expect(prodCountsAfterCheckout).toEqual({
      ok: true,
      orders: 0,
      pickupNames: 0,
      activeQueue: 0,
    });

    // 3b. Replay Development guest order cookie against Production Guest HTTP & Realtime credential routes -> 404 GUEST_ACCESS_DENIED.
    const devGuestCookies = await devGuestAContext.cookies();
    const devGuestCookieHeader = devGuestCookies.map((c) => `${c.name}=${c.value}`).join("; ");
    expect(devGuestCookieHeader).toContain(`__Secure-coffee-order-${orderA}=`);

    const crossEnvGuestOrderRes = await fetch(`${prodGuestUrl}/api/guest/orders/${orderA}`, {
      headers: { cookie: devGuestCookieHeader },
    });
    expect(crossEnvGuestOrderRes.status).toBe(404);
    const crossEnvGuestOrderBody = (await crossEnvGuestOrderRes.json()) as {
      ok: false;
      code: string;
    };
    expect(crossEnvGuestOrderBody.code).toBe("GUEST_ACCESS_DENIED");

    const crossEnvGuestRtRes = await fetch(`${prodGuestUrl}/api/guest/orders/${orderA}/realtime`, {
      headers: { cookie: devGuestCookieHeader, origin: prodGuestUrl },
    });
    expect(crossEnvGuestRtRes.status).toBe(404);

    // 3c. Replay Development admin auth session cookie against Production Admin endpoints -> 401.
    const devHostCookies = await devHostContext.cookies();
    const devHostCookieHeader = devHostCookies.map((c) => `${c.name}=${c.value}`).join("; ");
    expect(devHostCookieHeader.length).toBeGreaterThan(10);

    const crossEnvAdminOpsRes = await fetch(`${prodAdminUrl}/api/admin/operations`, {
      headers: { cookie: devHostCookieHeader },
    });
    const crossEnvAdminRepRes = await fetch(`${prodAdminUrl}/api/admin/reporting`, {
      headers: { cookie: devHostCookieHeader },
    });
    const crossEnvAdminRtRes = await fetch(`${prodAdminUrl}/api/admin/realtime`, {
      headers: { cookie: devHostCookieHeader, origin: prodAdminUrl },
    });
    expect(crossEnvAdminOpsRes.status).toBe(401);
    expect(crossEnvAdminRepRes.status).toBe(401);
    expect(crossEnvAdminRtRes.status).toBe(401);

    // 3d. Development host Google account ("Dev owner test account") attempting OAuth sign-in on Production Admin is denied.
    const prodWrongHost = await prodWrongHostContext.newPage();
    await prodWrongHost.goto(prodAdminUrl);
    await prodWrongHost.getByRole("button", { name: "Iniciar sesión con Google" }).click();
    await prodWrongHost.getByRole("link", { name: "Dev owner test account" }).click();
    await expect(prodWrongHost).toHaveURL(`${prodAdminUrl}/?auth=denied`);
    await expect(prodWrongHost.getByRole("button", { name: "Abrir servicio" })).toHaveCount(0);
    const wrongHostProdOps = await prodWrongHost.request.get(`${prodAdminUrl}/api/admin/operations`);
    expect(wrongHostProdOps.status()).toBe(401);

    // 3e. Replay Development ES256 Realtime tokens (order, host, menu) against Production Supabase Realtime -> CHANNEL_ERROR.
    const devOrderCredRes = await devGuestA.request.get(
      `${devGuestUrl}/api/guest/orders/${orderA}/realtime`,
    );
    expect(devOrderCredRes.status()).toBe(200);
    const devOrderCred = (await devOrderCredRes.json()) as { token: string; topic: string };

    const devMenuCredRes = await devGuestA.request.get(`${devGuestUrl}/api/guest/realtime/menu`);
    expect(devMenuCredRes.status()).toBe(200);
    const devMenuCred = (await devMenuCredRes.json()) as { token: string; topic: string };

    const devHostCredRes = await devHost.request.get(`${devAdminUrl}/api/admin/realtime`);
    expect(devHostCredRes.status()).toBe(200);
    const devHostCred = (await devHostCredRes.json()) as { token: string; topic: string };

    const crossRtOrder = await joinWithToken(
      prodSupabaseUrl,
      prodPublishableKey,
      devOrderCred.topic,
      devOrderCred.token,
    );
    const crossRtHost = await joinWithToken(
      prodSupabaseUrl,
      prodPublishableKey,
      devHostCred.topic,
      devHostCred.token,
    );
    const crossRtMenu = await joinWithToken(
      prodSupabaseUrl,
      prodPublishableKey,
      devMenuCred.topic,
      devMenuCred.token,
    );
    expect(crossRtOrder.status).toBe("CHANNEL_ERROR");
    expect(crossRtHost.status).toBe("CHANNEL_ERROR");
    expect(crossRtMenu.status).toBe("CHANNEL_ERROR");
    await Promise.all([
      crossRtOrder.client.disconnect(),
      crossRtHost.client.disconnect(),
      crossRtMenu.client.disconnect(),
    ]);

    // 4. Second guest with the SAME pickup name submits Americano (with short 15s clock offset for 24h expiry proof) and is isolated from Guest A.
    const devGuestB = await devGuestBContext.newPage();
    await installAudioCounter(devGuestB);
    await devGuestB.goto(devGuestUrl);
    await devGuestB.getByRole("button", { name: /^Americano/ }).click();
    await devGuestB.getByRole("button", { name: "Agregar al pedido" }).click();
    await devGuestB.getByRole("textbox", { name: /Nombre para retirar/ }).fill(syntheticPickupName);

    await controlPost(devControlUrl, "/clock-offset", { secondsRemaining: 25 });
    let orderB = "";
    let orderBExpiresAt = "";
    let americanoItemId = "";
    try {
      const submitPromise = devGuestB.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          /\/api\/guest\/checkout\/[\da-f-]+$/i.test(new URL(res.url()).pathname),
      );
      await devGuestB.getByRole("button", { name: "Confirmar pedido" }).click();
      const submitBody = (await (await submitPromise).json()) as {
        ok: true;
        order: { id: string; expiresAt: string; items: { id: string }[] };
      };
      expect(submitBody.ok).toBe(true);
      orderB = submitBody.order.id;
      orderBExpiresAt = submitBody.order.expiresAt;
      americanoItemId = submitBody.order.items[0].id;
    } finally {
      await controlPost(devControlUrl, "/clock-offset", { reset: true });
    }

    await expect(devGuestB.getByRole("heading", { name: "Estado de tu pedido" })).toBeVisible();
    expect(orderB).not.toBe(orderA);

    const sameNameCrossHttp = await devGuestB.request.get(`${devGuestUrl}/api/guest/orders/${orderA}`);
    expect(sameNameCrossHttp.status()).toBe(404);

    const guestBCredRes = await devGuestB.request.get(
      `${devGuestUrl}/api/guest/orders/${orderB}/realtime`,
    );
    expect(guestBCredRes.status()).toBe(200);
    const guestBCred = (await guestBCredRes.json()) as { token: string; topic: string };

    const sameNameCrossRt = await joinWithToken(
      devSupabaseUrl,
      devPublishableKey,
      `coffee:order:${orderA}`,
      guestBCred.token,
    );
    expect(sameNameCrossRt.status).toBe("CHANNEL_ERROR");
    await sameNameCrossRt.client.disconnect();

    // 5. Host prepares & completes Drink 1 (Capuchino) while Drink 2 waits -> single ready alert, zero idle polling.
    await devHost.getByRole("button", { name: /^Preparar Capuchino/ }).first().click();
    await devHost.getByRole("button", { name: /^Marcar listo Capuchino/ }).first().click();

    await expect(devGuestA.getByTestId("guest-ready-alert")).toContainText("Capuchino", {
      timeout: 10_000,
    });
    await expect(devGuestA.getByText("Listo", { exact: true })).toBeVisible();
    await expect(devGuestA.getByText("Recibido", { exact: true })).toBeVisible();
    const cueCountAfterFirstReady = await devGuestA.evaluate(
      () => (window as unknown as { __cpCueCount: number }).__cpCueCount,
    );
    expect(cueCountAfterFirstReady).toBe(1);

    const sameNameSecondGuestSawReadyAlert =
      (await devGuestB.getByTestId("guest-ready-alert").count()) > 0;
    expect(sameNameSecondGuestSawReadyAlert).toBe(false);

    await devGuestA.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await devGuestA.waitForTimeout(400);
    const cueCountAfterVisibilityReconcile = await devGuestA.evaluate(
      () => (window as unknown as { __cpCueCount: number }).__cpCueCount,
    );
    expect(cueCountAfterVisibilityReconcile).toBe(1);

    const guestAReload = await devGuestAContext.newPage();
    await installBlockedAudio(guestAReload);
    await guestAReload.goto(`${devGuestUrl}/?pedido=${orderA}`);
    await expect(guestAReload.getByText("Listo", { exact: true })).toBeVisible({ timeout: 10_000 });
    const reloadEmittedHistoricalAlert =
      (await guestAReload.getByTestId("guest-ready-alert").count()) > 0;
    expect(reloadEmittedHistoricalAlert).toBe(false);

    // Measure idle HTTP polling over 4.5 seconds across Guest A, Guest B, and Host
    let idleGuestA = 0;
    let idleGuestB = 0;
    let idleHost = 0;
    const onGuestAReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes("/api/guest/orders/") || req.url().includes("/api/guest/menu")) {
        idleGuestA += 1;
      }
    };
    const onGuestBReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes("/api/guest/orders/") || req.url().includes("/api/guest/menu")) {
        idleGuestB += 1;
      }
    };
    const onHostReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes("/api/admin/operations")) {
        idleHost += 1;
      }
    };
    devGuestA.on("request", onGuestAReq);
    devGuestB.on("request", onGuestBReq);
    devHost.on("request", onHostReq);
    await devGuestA.waitForTimeout(4_500);
    devGuestA.off("request", onGuestAReq);
    devGuestB.off("request", onGuestBReq);
    devHost.off("request", onHostReq);
    expect({ idleGuestA, idleGuestB, idleHost }).toEqual({
      idleGuestA: 0,
      idleGuestB: 0,
      idleHost: 0,
    });

    // 6. Simulate Realtime outage while Drink 2 (Cold Brew con agua con gas) completes -> reconnect recovers without duplicate Capuchino alert.
    await devHost
      .getByRole("button", { name: /^Preparar Cold Brew con agua con gas/ })
      .first()
      .click();
    await expect(devGuestA.getByText("En preparación", { exact: true })).toBeVisible({
      timeout: 10_000,
    });

    await controlPost(devControlUrl, "/outage", { enabled: true });
    await expect(devGuestA.getByTestId("guest-live-status")).toContainText("Reconectando", {
      timeout: 10_000,
    });

    await devHost
      .getByRole("button", { name: /^Marcar listo Cold Brew con agua con gas/ })
      .first()
      .click();
    await expect(
      devHost.getByRole("button", { name: /^Marcar listo Cold Brew con agua con gas/ }),
    ).toHaveCount(0);

    await controlPost(devControlUrl, "/outage", { enabled: false });
    await expect(devGuestA.getByTestId("guest-live-status")).toHaveCount(0, { timeout: 15_000 });
    await expect(devGuestA.getByTestId("guest-ready-alert")).toContainText(
      "Cold Brew con agua con gas",
      { timeout: 10_000 },
    );
    const alertTextAfterReconnect =
      (await devGuestA.getByTestId("guest-ready-alert").textContent()) ?? "";
    const reconnectDuplicatedFirstDrinkAlert = alertTextAfterReconnect.includes("Capuchino");
    expect(reconnectDuplicatedFirstDrinkAlert).toBe(false);
    const cueCountAfterReconnectReady = await devGuestA.evaluate(
      () => (window as unknown as { __cpCueCount: number }).__cpCueCount,
    );
    expect(cueCountAfterReconnectReady).toBe(2);
    await guestAReload.close();

    // 7. Exact 24h guest expiry boundary & held Realtime channel cutoff on Order B while physical pickup name still exists.
    const heldOrderB = await joinWithToken(
      devSupabaseUrl,
      devPublishableKey,
      guestBCred.topic,
      guestBCred.token,
    );
    let beforeExpiryGetStatus = 0;
    let atExpiryGetStatus = 0;
    let atExpiryRealtimeStatus = 0;
    let atExpiryCancelStatus = 0;
    let retainedNamesBeforeCleanup = 0;
    let postExpiryRealtimeMessagesDelivered = 0;

    try {
      expect(heldOrderB.status).toBe("SUBSCRIBED");
      const receivedAfterExpiry: unknown[] = [];
      heldOrderB.channel.on("broadcast", { event: "changed" }, (payload) => {
        receivedAfterExpiry.push(payload);
      });

      const orderBUrl = `${devGuestUrl}/api/guest/orders/${orderB}`;
      const beforeMsgRes = await controlPost(devControlUrl, "/count-topic-messages", {
        topic: guestBCred.topic,
      });
      const beforeTopicMessages = Number(beforeMsgRes.count);

      await controlPost(devControlUrl, "/order-expiry-boundary", {
        orderId: orderB,
        boundary: "before",
      });
      beforeExpiryGetStatus = (await devGuestB.request.get(orderBUrl)).status();
      expect(beforeExpiryGetStatus).toBe(200);

      const atExpiry = await controlPost(devControlUrl, "/order-expiry-boundary", {
        orderId: orderB,
        boundary: "exact",
      });
      retainedNamesBeforeCleanup = Number(atExpiry.retainedNames);
      expect(retainedNamesBeforeCleanup).toBe(1);

      atExpiryGetStatus = (await devGuestB.request.get(orderBUrl)).status();
      atExpiryRealtimeStatus = (await devGuestB.request.get(`${orderBUrl}/realtime`)).status();
      atExpiryCancelStatus = (
        await devGuestB.request.post(`${orderBUrl}/items/${americanoItemId}/cancel`, {
          headers: { Origin: devGuestUrl },
          data: {},
        })
      ).status();
      expect(atExpiryGetStatus).toBe(404);
      expect(atExpiryRealtimeStatus).toBe(404);
      expect(atExpiryCancelStatus).toBe(404);

      await devHost.getByRole("button", { name: /^Preparar Americano/ }).first().click();
      await devHost.getByRole("button", { name: /^Marcar listo Americano/ }).first().click();
      await expect(devHost.getByRole("button", { name: /^Marcar listo Americano/ })).toHaveCount(0);

      const remainingMs = Date.parse(orderBExpiresAt) - Date.now();
      if (remainingMs > 0) {
        await devGuestB.waitForTimeout(remainingMs + 800);
      }

      const afterMsgRes = await controlPost(devControlUrl, "/count-topic-messages", {
        topic: guestBCred.topic,
      });
      expect(Number(afterMsgRes.count)).toBe(beforeTopicMessages);
      postExpiryRealtimeMessagesDelivered = receivedAfterExpiry.length;
      expect(postExpiryRealtimeMessagesDelivered).toBe(0);
    } finally {
      await heldOrderB.client.disconnect();
      await controlPost(devControlUrl, "/clock-offset", { reset: true });
    }

    // 8. Host navigates to /informes -> verify anonymous metrics, customized drink breakdown, and zero pickup-name leakage.
    await devHost.getByRole("link", { name: "Ver informes" }).click();
    await expect(devHost.getByRole("heading", { name: "Informes", exact: true })).toBeVisible();

    const reportParams = new URLSearchParams({
      from: await devHost.getByLabel("Desde").inputValue(),
      through: await devHost.getByLabel("Hasta").inputValue(),
    });
    const reportingUrl = `${devAdminUrl}/api/admin/reporting?${reportParams}`;
    const reportResponse = await devHost.request.get(reportingUrl);
    expect(reportResponse.status()).toBe(200);
    const reportCacheControl = reportResponse.headers()["cache-control"] ?? "";
    expect(reportCacheControl).toContain("no-store");
    const reportingJsonText = await reportResponse.text();
    const reportPayload = JSON.parse(reportingJsonText) as {
      ok: true;
      report: {
        fulfilledOrders: number;
        servedDrinks: number;
        timedDrinks: number;
        averagePreparationSeconds: number;
        breakdown: Array<{
          recipeKey: string;
          sweetness: string;
          ice: string;
          extraShot: boolean;
          servedDrinks: number;
        }>;
        history: Array<{
          items: Array<{ recipeKey: string; status: string }>;
        }>;
      };
    };

    expect(reportPayload.report.fulfilledOrders).toBe(2);
    expect(reportPayload.report.servedDrinks).toBe(3);
    expect(reportPayload.report.timedDrinks).toBe(3);
    expect(
      reportPayload.report.breakdown.some(
        (row) =>
          row.recipeKey === "capuchino" &&
          row.sweetness === "high" &&
          row.extraShot === true &&
          row.servedDrinks === 1,
      ),
    ).toBe(true);
    expect(
      reportPayload.report.breakdown.some(
        (row) =>
          row.recipeKey === "cold_brew_agua_con_gas" &&
          row.sweetness === "medium" &&
          row.ice === "extra" &&
          row.servedDrinks === 1,
      ),
    ).toBe(true);

    const reportingPageText = (await devHost.locator("main").textContent()) ?? "";
    expect(reportingJsonText.toLowerCase()).not.toContain("lucía");
    expect(reportingPageText.toLowerCase()).not.toContain("lucía");

    // Final check: Production DB is STILL completely empty after the entire Development/Preview journey.
    const finalDevCounts = await controlPost(devControlUrl, "/db-counts", {});
    const finalProdCounts = await controlPost(prodControlUrl, "/db-counts", {});
    expect(finalDevCounts.orders).toBe(2);
    expect(finalProdCounts).toEqual({
      ok: true,
      orders: 0,
      pickupNames: 0,
      activeQueue: 0,
    });

    // Record structured evidence back to the orchestrator for model invariant evaluation.
    await controlPost(devControlUrl, "/record-evidence", {
      isolation: {
        devOrdersCount: finalDevCounts.orders,
        prodOrdersCount: finalProdCounts.orders,
        prodPickupNamesCount: finalProdCounts.pickupNames,
        prodHostActiveQueueCount: finalProdCounts.activeQueue,
        crossEnvGuestOrderReadStatus: crossEnvGuestOrderRes.status,
        crossEnvGuestOrderReadCode: crossEnvGuestOrderBody.code,
        crossEnvGuestRealtimeCredStatus: crossEnvGuestRtRes.status,
        crossEnvAdminOperationsStatus: crossEnvAdminOpsRes.status,
        crossEnvAdminReportingStatus: crossEnvAdminRepRes.status,
        crossEnvAdminRealtimeStatus: crossEnvAdminRtRes.status,
        wrongHostOnProdRedirectedDenied: true,
        wrongHostOnProdOperationsStatus: wrongHostProdOps.status(),
        devTokenOnProdRealtimeOrderStatus: crossRtOrder.status,
        devTokenOnProdRealtimeHostStatus: crossRtHost.status,
        devTokenOnProdRealtimeMenuStatus: crossRtMenu.status,
      },
      journey: {
        customizedDrinks: [
          {
            recipeKey: "capuchino",
            temperature: "hot",
            sweetness: "high",
            ice: "none",
            extraShot: true,
          },
          {
            recipeKey: "cold_brew_agua_con_gas",
            temperature: "cold",
            sweetness: "medium",
            ice: "extra",
            extraShot: false,
          },
        ],
        cartSummariesDistinct,
        availabilityToggleObservedLive: true,
        sameNameSecondGuestDeniedHttpStatus: sameNameCrossHttp.status(),
        sameNameSecondGuestDeniedRealtimeStatus: sameNameCrossRt.status,
        sameNameSecondGuestSawReadyAlert,
        cueCountAfterFirstReady,
        cueCountAfterVisibilityReconcile,
        reloadEmittedHistoricalAlert,
        idleReads: {
          guestA: idleGuestA,
          guestB: idleGuestB,
          host: idleHost,
        },
        outageReconnectBannerObserved: true,
        cueCountAfterReconnectReady,
        reconnectAlertDrinkName: "Cold Brew con agua con gas",
        reconnectDuplicatedFirstDrinkAlert,
        expiryBoundary: {
          beforeExpiryGetStatus,
          atExpiryGetStatus,
          atExpiryRealtimeStatus,
          atExpiryCancelStatus,
          retainedNamesBeforeCleanup,
          postExpiryRealtimeMessagesDelivered,
        },
        reporting: {
          status: reportResponse.status(),
          cacheControl: reportCacheControl,
          fulfilledOrders: reportPayload.report.fulfilledOrders,
          servedDrinks: reportPayload.report.servedDrinks,
          timedDrinks: reportPayload.report.timedDrinks,
          averagePreparationSeconds: reportPayload.report.averagePreparationSeconds,
          breakdownRecipes: reportPayload.report.breakdown.map((row) => row.recipeKey),
          historyItemStatuses: reportPayload.report.history.flatMap((entry) =>
            entry.items.map((item) => item.status),
          ),
        },
        knownPickupNames: [syntheticPickupName, "Lucía"],
        inspectedPayloads: {
          reportingJson: reportingJsonText,
          reportingPageText,
        },
      },
    });
  } finally {
    await Promise.all([
      devHostContext.close(),
      devGuestAContext.close(),
      devGuestBContext.close(),
      prodWrongHostContext.close(),
    ]);
  }
});
