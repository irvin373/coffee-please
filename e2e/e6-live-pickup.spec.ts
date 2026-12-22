import { RealtimeClient } from "@supabase/realtime-js";
import { expect, test } from "@playwright/test";

const guestUrl = "http://localhost:3100";
const adminUrl = "http://localhost:3101";

test.skip(process.env.E6_LIVE_PICKUP !== "1", "Run with the disposable E6 live pickup fixture");

async function controlPost(path: string, body: Record<string, unknown>) {
  const controlUrl = process.env.E6_CONTROL_URL;
  expect(controlUrl).toBeTruthy();
  const response = await fetch(`${controlUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

async function countTopicMessages(topic: string): Promise<number> {
  const result = await controlPost("/count-topic-messages", { topic });
  return Number(result.count);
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
  broadcastAck = false,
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
      broadcast: { ack: broadcastAck, self: false },
      presence: { enabled: false },
    },
  });
  const outcome = await new Promise<{ status: string; errorMessage: string }>((resolve) => {
    let settled = false;
    channel.subscribe((nextStatus, err) => {
      if (!settled && (nextStatus === "SUBSCRIBED" || nextStatus === "CHANNEL_ERROR" || nextStatus === "TIMED_OUT")) {
        settled = true;
        resolve({ status: nextStatus, errorMessage: err?.message ?? "" });
      }
    });
  });
  return { client, channel, status: outcome.status, errorMessage: outcome.errorMessage };
}

test("delivers private live updates, alerts once, recovers outages, isolates guests, and stops on revoke/expiry", async ({ browser }) => {
  test.setTimeout(120_000);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;

  const hostContext = await browser.newContext();
  const guestAContext = await browser.newContext();
  const guestBContext = await browser.newContext();
  const guestCContext = await browser.newContext();

  try {
    // 1. Host signs in and opens service; Guest A observes live menu updates without reload.
    const host = await hostContext.newPage();
    await installAudioCounter(host);
    await host.goto(adminUrl);
    await host.getByRole("button", { name: "Iniciar sesión con Google" }).click();
    await host.getByRole("link", { name: "Owner test account" }).click();
    await expect(host.getByRole("button", { name: "Abrir servicio" })).toBeVisible();
    await expect(host.getByTestId("host-new-order-alert")).toHaveCount(0);

    const guestA = await guestAContext.newPage();
    await installAudioCounter(guestA);
    await guestA.goto(guestUrl);
    await expect(guestA.getByText("Servicio cerrado", { exact: true })).toBeVisible();

    await host.getByRole("button", { name: "Abrir servicio" }).click();
    await expect(host.getByText("Servicio abierto", { exact: true })).toBeVisible();
    await expect(guestA.getByText("Servicio abierto", { exact: true })).toBeVisible({ timeout: 10_000 });

    const espressoToggle = host.getByRole("button", { name: "Disponibilidad de Espresso" });
    await espressoToggle.click();
    await expect(espressoToggle).toHaveAttribute("aria-pressed", "false");
    await guestA.getByRole("button", { name: /^Espresso/ }).click();
    await expect(guestA.getByRole("button", { name: /^No disponible$/ })).toBeDisabled({ timeout: 10_000 });

    await espressoToggle.click();
    await expect(espressoToggle).toHaveAttribute("aria-pressed", "true");
    await expect(guestA.getByRole("button", { name: /^Agregar al pedido$/ })).toBeEnabled({ timeout: 10_000 });

    // 2. Guest A submits a 2-drink order (Latte + Espresso) with shared pickup name.
    await guestA.getByRole("button", { name: /^Latte/ }).click();
    await guestA.getByRole("button", { name: "Agregar al pedido" }).click();
    await guestA.getByRole("button", { name: "Agregar otra bebida" }).click();
    await guestA.getByRole("button", { name: /^Espresso/ }).click();
    await guestA.getByRole("button", { name: "Agregar al pedido" }).click();
    await guestA.getByRole("textbox", { name: /Nombre para retirar/ }).fill("Mismo Nombre");
    await guestA.getByRole("button", { name: "Confirmar pedido" }).click();
    await expect(guestA.getByRole("heading", { name: "Estado de tu pedido" })).toBeVisible();
    await expect(guestA).toHaveURL(/\/\?pedido=[\da-f-]{36}$/i);
    const orderA = new URL(guestA.url()).searchParams.get("pedido")!;

    await expect(host.getByText("Pedido de Mismo Nombre")).toBeVisible({ timeout: 10_000 });
    await expect(host.getByTestId("host-new-order-alert")).toBeVisible({ timeout: 10_000 });

    // 3. Guest B submits Capuchino with the exact same pickup name and cannot read Guest A.
    const guestB = await guestBContext.newPage();
    await installAudioCounter(guestB);
    await guestB.goto(guestUrl);
    await guestB.getByRole("button", { name: /^Capuchino/ }).click();
    await guestB.getByRole("button", { name: "Agregar al pedido" }).click();
    await guestB.getByRole("textbox", { name: /Nombre para retirar/ }).fill("Mismo Nombre");
    await guestB.getByRole("button", { name: "Confirmar pedido" }).click();
    await expect(guestB.getByRole("heading", { name: "Estado de tu pedido" })).toBeVisible();
    await expect(guestB).toHaveURL(/\/\?pedido=[\da-f-]{36}$/i);
    const orderB = new URL(guestB.url()).searchParams.get("pedido")!;
    expect(orderB).not.toBe(orderA);
    await expect(guestB.getByRole("heading", { name: "Capuchino" })).toBeVisible();
    await expect(guestB.getByRole("heading", { name: "Latte" })).toHaveCount(0);

    for (const crossPath of [
      `/api/guest/orders/${orderA}`,
      `/api/guest/orders/${orderA}/realtime`,
    ]) {
      const denied = await guestB.request.get(`${guestUrl}${crossPath}`);
      expect(denied.status()).toBe(404);
      expect(denied.headers()["cache-control"]).toContain("no-store");
      expect(await denied.json()).toEqual({ ok: false, code: "GUEST_ACCESS_DENIED" });
    }

    // 4. One ready drink alerts once; foreground reconcile does not duplicate; reload emits zero historical alerts.
    await host.getByRole("button", { name: /^Preparar Latte/ }).first().click();
    await host.getByRole("button", { name: /^Marcar listo Latte/ }).first().click();

    await expect(guestA.getByTestId("guest-ready-alert")).toContainText("Latte", { timeout: 10_000 });
    await expect(guestA.getByText("Listo", { exact: true })).toBeVisible();
    await expect(guestA.getByText("Recibido", { exact: true })).toBeVisible();
    expect(await guestA.evaluate(() => (window as unknown as { __cpCueCount: number }).__cpCueCount)).toBe(1);
    await expect(guestB.getByTestId("guest-ready-alert")).toHaveCount(0);
    await expect(guestB.getByText("Listo", { exact: true })).toHaveCount(0);

    await guestA.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await guestA.waitForTimeout(500);
    expect(await guestA.evaluate(() => (window as unknown as { __cpCueCount: number }).__cpCueCount)).toBe(1);

    const guestAReload = await guestAContext.newPage();
    await installBlockedAudio(guestAReload);
    await guestAReload.goto(`${guestUrl}/?pedido=${orderA}`);
    await expect(guestAReload.getByText("Listo", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(guestAReload.getByTestId("guest-ready-alert")).toHaveCount(0);

    // 5. Verify zero timed order/menu/operations HTTP reads while idle.
    let idleGuestAReads = 0;
    let idleGuestBReads = 0;
    let idleHostReads = 0;
    const onGuestAReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes("/api/guest/orders/") || req.url().includes("/api/guest/menu")) idleGuestAReads += 1;
    };
    const onGuestBReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes("/api/guest/orders/") || req.url().includes("/api/guest/menu")) idleGuestBReads += 1;
    };
    const onHostReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes("/api/admin/operations")) idleHostReads += 1;
    };
    guestA.on("request", onGuestAReq);
    guestB.on("request", onGuestBReq);
    host.on("request", onHostReq);
    await guestA.waitForTimeout(4_500);
    guestA.off("request", onGuestAReq);
    guestB.off("request", onGuestBReq);
    host.off("request", onHostReq);
    expect({ idleGuestAReads, idleGuestBReads, idleHostReads }).toEqual({
      idleGuestAReads: 0,
      idleGuestBReads: 0,
      idleHostReads: 0,
    });

    // 6. Denied channel joins & denied browser publishing against real Supabase Realtime RLS + UI 403 fallback.
    const guestBCredRes = await guestB.request.get(`${guestUrl}/api/guest/orders/${orderB}/realtime`);
    expect(guestBCredRes.status()).toBe(200);
    expect(guestBCredRes.headers()["cache-control"]).toBe("private, no-store");
    const guestBCred = await guestBCredRes.json() as { ok: true; token: string; topic: string; expiresAt: string };
    expect(guestBCred.topic).toBe(`coffee:order:${orderB}`);

    const wrongOrderJoin = await joinWithToken(supabaseUrl, publishableKey, `coffee:order:${orderA}`, guestBCred.token);
    expect(wrongOrderJoin.status).toBe("CHANNEL_ERROR");
    await wrongOrderJoin.client.disconnect();

    const hostTopicJoin = await joinWithToken(supabaseUrl, publishableKey, "coffee:host", guestBCred.token);
    expect(hostTopicJoin.status).toBe("CHANNEL_ERROR");
    await hostTopicJoin.client.disconnect();

    const beforeClientSend = await countTopicMessages(`coffee:order:${orderB}`);
    const ownOrderJoin = await joinWithToken(supabaseUrl, publishableKey, `coffee:order:${orderB}`, guestBCred.token, true);
    expect(ownOrderJoin.status).toBe("SUBSCRIBED");
    let forgedGuestBReads = 0;
    const onForgedGuestBReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes(`/api/guest/orders/${orderB}`)) forgedGuestBReads += 1;
    };
    guestB.on("request", onForgedGuestBReq);
    const sendResult = await ownOrderJoin.channel.send(
      {
        type: "broadcast",
        event: "changed",
        payload: { forged: true },
      },
      { timeout: 2_000 },
    );
    await guestB.waitForTimeout(500);
    guestB.off("request", onForgedGuestBReq);
    expect(sendResult).not.toBe("ok");
    expect(forgedGuestBReads).toBe(0);
    expect(await countTopicMessages(`coffee:order:${orderB}`)).toBe(beforeClientSend);
    await ownOrderJoin.client.disconnect();

    const guestADeniedTab = await guestAContext.newPage();
    await installBlockedAudio(guestADeniedTab);
    await guestADeniedTab.route(`**/api/guest/orders/${orderA}/realtime`, (route) =>
      route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ ok: false, code: "ORIGIN_DENIED" }) }),
    );
    await guestADeniedTab.goto(`${guestUrl}/?pedido=${orderA}`);
    await expect(guestADeniedTab.getByTestId("guest-live-status")).toBeVisible({ timeout: 10_000 });
    await expect(guestADeniedTab.getByText("Listo", { exact: true })).toBeVisible();
    await guestADeniedTab.getByRole("button", { name: "Actualizar estado" }).click();
    await expect(guestADeniedTab.getByText("Listo", { exact: true })).toBeVisible();
    await guestADeniedTab.close();

    // 7. Network outage & missed event recovery without duplicate alert for Latte.
    await host.getByRole("button", { name: /^Preparar Espresso/ }).first().click();
    await expect(guestA.getByText("En preparación", { exact: true })).toBeVisible({ timeout: 10_000 });

    await controlPost("/outage", { enabled: true });
    await expect(guestA.getByTestId("guest-live-status")).toContainText("Reconectando", { timeout: 10_000 });
    await expect(guestAReload.getByTestId("guest-live-status")).toContainText("Reconectando", { timeout: 10_000 });

    await host.getByRole("button", { name: /^Marcar listo Espresso/ }).first().click();
    await expect(host.getByRole("button", { name: /^Marcar listo Espresso/ })).toHaveCount(0);

    await controlPost("/outage", { enabled: false });
    await expect(guestA.getByTestId("guest-live-status")).toHaveCount(0, { timeout: 15_000 });
    await expect(guestA.getByTestId("guest-ready-alert")).toContainText("Espresso", { timeout: 10_000 });
    await expect(guestA.getByTestId("guest-ready-alert")).not.toContainText("Latte");
    expect(await guestA.evaluate(() => (window as unknown as { __cpCueCount: number }).__cpCueCount)).toBe(2);

    // Visual alert also renders cleanly when browser blocks AudioContext/autoplay.
    await expect(guestAReload.getByTestId("guest-ready-alert")).toContainText("Espresso", { timeout: 15_000 });
    await guestAReload.close();

    // 8. Held connection across order revocation.
    const beforeRevokeCount = await countTopicMessages(`coffee:order:${orderB}`);
    await controlPost("/revoke-order", { orderId: orderB });
    await host.getByRole("button", { name: /^Preparar Capuchino/ }).first().click();
    await expect(host.getByRole("button", { name: /^Marcar listo Capuchino/ })).toBeVisible();
    await guestB.waitForTimeout(1_000);

    expect(await countTopicMessages(`coffee:order:${orderB}`)).toBe(beforeRevokeCount);
    await expect(guestB.getByText("En preparación", { exact: true })).toHaveCount(0);
    expect((await guestB.request.get(`${guestUrl}/api/guest/orders/${orderB}/realtime`)).status()).toBe(404);
    expect((await guestB.request.get(`${guestUrl}/api/guest/orders/${orderB}`)).status()).toBe(404);

    await guestB.getByRole("button", { name: "Actualizar estado" }).click();
    await expect(guestB.getByRole("alert").filter({ hasText: "No podemos mostrar este pedido" })).toBeVisible();

    // 9. Held connection across 24h order expiry (via disposable clock_config at checkout).
    const guestC = await guestCContext.newPage();
    await guestC.goto(guestUrl);
    await guestC.getByRole("button", { name: /^Americano/ }).click();
    await guestC.getByRole("button", { name: "Agregar al pedido" }).click();
    await guestC.getByRole("textbox", { name: /Nombre para retirar/ }).fill("Expira Pronto");

    await controlPost("/clock-offset", { secondsRemaining: 15 });
    let orderC = "";
    let orderCExpiresAt = "";
    let americanoItem = "";
    try {
      const submitResponsePromise = guestC.waitForResponse(
        (res) => res.request().method() === "POST" && /\/api\/guest\/checkout\/[\da-f-]+$/i.test(new URL(res.url()).pathname),
      );
      await guestC.getByRole("button", { name: "Confirmar pedido" }).click();
      const submitBody = await (await submitResponsePromise).json() as {
        ok: true;
        order: { id: string; expiresAt: string; items: { id: string }[] };
      };
      expect(submitBody.ok).toBe(true);
      orderC = submitBody.order.id;
      orderCExpiresAt = submitBody.order.expiresAt;
      americanoItem = submitBody.order.items[0].id;
    } finally {
      await controlPost("/clock-offset", { reset: true });
    }

    await expect(guestC.getByRole("heading", { name: "Estado de tu pedido" })).toBeVisible();
    const orderCCredRes = await guestC.request.get(`${guestUrl}/api/guest/orders/${orderC}/realtime`);
    expect(orderCCredRes.status()).toBe(200);
    const orderCCred = await orderCCredRes.json() as { ok: true; token: string; topic: string; expiresAt: string };
    expect(orderCCred.topic).toBe(`coffee:order:${orderC}`);
    expect(Date.parse(orderCCred.expiresAt)).toBeLessThanOrEqual(Date.parse(orderCExpiresAt));

    const held = await joinWithToken(supabaseUrl, publishableKey, orderCCred.topic, orderCCred.token);
    try {
      expect(held.status).toBe("SUBSCRIBED");
      const received: unknown[] = [];
      held.channel.on("broadcast", { event: "changed" }, (signal) => received.push(signal));

      const orderUrl = `${guestUrl}/api/guest/orders/${orderC}`;
      const beforeExpiryCount = await countTopicMessages(orderCCred.topic);
      await controlPost("/order-expiry-boundary", { orderId: orderC, boundary: "before" });
      expect((await guestC.request.get(orderUrl)).status()).toBe(200);
      const atExpiry = await controlPost("/order-expiry-boundary", { orderId: orderC, boundary: "exact" });
      expect(atExpiry.retainedNames).toBe(1); // The cleanup job has not run.
      expect((await guestC.request.get(orderUrl)).status()).toBe(404);
      expect((await guestC.request.get(`${orderUrl}/realtime`)).status()).toBe(404);
      expect((await guestC.request.post(`${orderUrl}/items/${americanoItem}/cancel`, {
        headers: { Origin: guestUrl }, data: {},
      })).status()).toBe(404);

      await host.getByRole("button", { name: /^Preparar Americano/ }).first().click();
      await host.getByRole("button", { name: /^Marcar listo Americano/ }).first().click();
      await expect(host.getByRole("button", { name: /^Marcar listo Americano/ })).toHaveCount(0);
      const remainingMs = Date.parse(orderCExpiresAt) - Date.now();
      if (remainingMs > 0) await guestC.waitForTimeout(remainingMs + 1_000);

      expect(await countTopicMessages(orderCCred.topic)).toBe(beforeExpiryCount);
      expect(received).toEqual([]);
      await expect(guestC.getByTestId("guest-ready-alert")).toHaveCount(0);
    } finally {
      held.client.disconnect();
      await controlPost("/clock-offset", { reset: true });
    }

    const refreshButton = guestC.getByRole("button", { name: "Actualizar estado" });
    if (await refreshButton.isVisible()) {
      await refreshButton.click();
    }
    await expect(guestC.getByRole("alert").filter({ hasText: "No podemos mostrar este pedido" })).toBeVisible();
  } finally {
    await Promise.all([
      hostContext.close(),
      guestAContext.close(),
      guestBContext.close(),
      guestCContext.close(),
    ]);
  }
});
