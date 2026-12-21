import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";

const origin = "http://localhost:3100";
const container = process.env.E4_DISPOSABLE_CONTAINER;
const label = process.env.E4_DISPOSABLE_LABEL;

function disposableSql(sql: string): string {
  if (!container || !/^[a-f0-9]{64}$/.test(container) || !label || !/^[a-f0-9-]{36}$/.test(label)) {
    throw new Error("Run the E4 suite through scripts/verify-e4-checkout.mjs");
  }
  const docker = (args: string[]) =>
    execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  const actualLabel = docker([
    "inspect", "--format", '{{ index .Config.Labels "coffee-please.e4" }}', container,
  ]);
  if (actualLabel !== label) throw new Error("Container does not belong to this E4 test run");
  return docker(["exec", container, "psql", "-U", "postgres", "-Atq", "-v", "ON_ERROR_STOP=1", "-c", sql]);
}

test.skip(!container, "Run with the disposable PostgreSQL fixture");

test("checkout rejects changed availability atomically, retries once, and tracks privately", async ({ browser }) => {
  const guest = await browser.newContext();
  const unrelated = await browser.newContext();

  try {
    const user = await guest.newPage();
    await user.goto(origin);
    await expect(user.getByText("Servicio abierto")).toBeVisible();
    await user.getByRole("button", { name: "Agregar al pedido" }).click();
    await user.getByRole("button", { name: "Agregar otra bebida" }).click();
    await user.getByRole("button", { name: "Espresso", exact: true }).click();
    await user.getByRole("button", { name: "Agregar al pedido" }).click();
    const name = user.getByRole("textbox", { name: /Nombre para retirar/ });
    await name.fill("Persona de prueba");
    const confirm = user.getByRole("button", { name: "Confirmar pedido" });

    disposableSql("UPDATE public.service SET accepting_orders = false;");
    await confirm.click();
    await expect(user.getByRole("alert").filter({ hasText: "El servicio está cerrado" })).toBeVisible();
    await expect(user.getByTestId(/^cart-item-/)).toHaveCount(2);
    expect(disposableSql("SELECT count(*) FROM public.orders;")).toBe("0");

    disposableSql("UPDATE public.service SET accepting_orders = true; UPDATE public.drinks SET available = false WHERE recipe_key = 'espresso';");
    await confirm.click();
    await expect(user.getByRole("alert").filter({ hasText: /algunas bebidas ya no están disponibles/i })).toBeVisible();
    await expect(user.getByTestId("cart-item-1")).toContainText("No disponible");
    await expect(name).toHaveValue("Persona de prueba");
    expect(disposableSql("SELECT count(*) FROM public.orders;")).toBe("0");

    disposableSql("UPDATE public.drinks SET available = true WHERE recipe_key = 'espresso';");
    const checkout = /\/api\/guest\/checkout\/[0-9a-f-]{36}$/;
    let firstOrderId: string | undefined;
    // The real server commits the first request; drop its response before the page receives it.
    await user.route(checkout, async (route) => {
      const response = await route.fetch();
      firstOrderId = (await response.json()).order?.id;
      await route.abort();
    }, { times: 1 });
    await confirm.click();
    const retry = user.getByRole("button", { name: "Reintentar envío" });
    await expect(retry).toBeVisible();
    expect(firstOrderId).toBeTruthy();
    expect(disposableSql("SELECT count(*) FROM public.orders;")).toBe("1");

    const responsePromise = user.waitForResponse((response) => checkout.test(response.url()));
    await retry.click();
    const retried = await (await responsePromise).json();
    expect(retried).toMatchObject({
      ok: true, order: { id: firstOrderId, items: [{ status: "received" }, { status: "received" }] },
    });
    expect(retried).not.toHaveProperty("orderToken");
    expect(disposableSql("SELECT count(*) FROM public.orders;")).toBe("1");

    const id = retried.order.id;
    const orderUrl = `${origin}/api/guest/orders/${id}`;
    const tracking = user.getByRole("heading", { name: "Estado de tu pedido" });
    await expect(tracking).toBeVisible();
    await expect(user).toHaveURL(`${origin}/?pedido=${id}`);
    expect(await guest.cookies(orderUrl)).toEqual([
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
        domain: "localhost",
        path: `/api/guest/orders/${id}`,
      }),
    ]);
    await user.reload();
    await expect(tracking).toBeVisible();
    await expect(user.getByText("Recibido", { exact: true })).toHaveCount(2);
    const restored = await guest.request.get(orderUrl);
    expect(restored.headers()["cache-control"]).toContain("no-store");
    expect((await unrelated.request.get(orderUrl)).status()).toBe(404);

    await user.getByRole("button", { name: "Cancelar Espresso (bebida 2)" }).click();
    await expect(user.getByText("Cancelado", { exact: true })).toBeVisible();
    await expect(user.getByText("Recibido", { exact: true })).toHaveCount(1);
    expect(await user.evaluate(() => document.cookie)).toBe("");
  } finally {
    await guest.close();
    await unrelated.close();
  }
});
