import { expect, test } from "@playwright/test";

const admin = "http://localhost:3101";
const guestUrl = "http://localhost:3100";

test.skip(process.env.E5_SYNTHETIC_HOST !== "1", "Run with the disposable E5 host fixture");

test("only the allowed host operates service and individual drinks", async ({ browser }) => {
  const wrongContext = await browser.newContext();
  const hostContext = await browser.newContext();
  const guestContext = await browser.newContext();
  try {
    const wrong = await wrongContext.newPage();
    await wrong.goto(admin);
    await wrong.getByRole("button", { name: "Iniciar sesión con Google" }).click();
    await wrong.getByRole("link", { name: "Other test account" }).click();
    await expect(wrong).toHaveURL(`${admin}/?auth=denied`);
    await expect(wrong.getByRole("button", { name: "Abrir servicio" })).toHaveCount(0);
    const denied = await wrong.request.get(`${admin}/api/admin/operations`);
    expect(denied.status()).toBe(401);
    expect(denied.headers()["cache-control"]).toContain("no-store");

    const host = await hostContext.newPage();
    await host.goto(admin);
    await host.getByRole("button", { name: "Iniciar sesión con Google" }).click();
    await host.getByRole("link", { name: "Owner test account" }).click();
    await host.getByRole("button", { name: "Abrir servicio" }).click();
    await expect(host.getByText("Servicio abierto", { exact: true })).toBeVisible();
    const espresso = host.getByRole("button", { name: "Disponibilidad de Espresso" });
    await espresso.click();
    await expect(espresso).toHaveAttribute("aria-pressed", "false");

    const guest = await guestContext.newPage();
    await guest.goto(guestUrl);
    await guest.getByRole("button", { name: /^Espresso/ }).click();
    await expect(guest.getByRole("button", { name: "No disponible", exact: true })).toBeDisabled();
    await espresso.click();
    await expect(espresso).toHaveAttribute("aria-pressed", "true");

    await guest.reload();
    await guest.getByRole("button", { name: "Agregar al pedido" }).click();
    await guest.getByRole("button", { name: "Agregar otra bebida" }).click();
    await guest.getByRole("button", { name: "Espresso", exact: true }).click();
    await guest.getByRole("button", { name: "Agregar al pedido" }).click();
    await guest.getByRole("textbox", { name: /Nombre para retirar/ }).fill("Prueba E5");
    await guest.getByRole("button", { name: "Confirmar pedido" }).click();
    await expect(guest.getByRole("heading", { name: "Estado de tu pedido" })).toBeVisible();

    await host.getByRole("button", { name: "Actualizar panel" }).click();
    await host.getByRole("button", { name: /^Preparar Latte/ }).click();
    const ready = host.getByRole("button", { name: /^Marcar listo Latte/ });
    await expect(ready).toBeVisible();
    await expect(host.getByRole("button", { name: /^Preparar Espresso/ })).toBeVisible();

    await host.getByRole("button", { name: "Cerrar servicio" }).click();
    await expect(host.getByText("Servicio cerrado", { exact: true })).toBeVisible();
    await ready.click();
    await expect(ready).toHaveCount(0);
    await expect(host.getByRole("button", { name: /^Preparar Espresso/ })).toBeVisible();

    await guest.getByRole("button", { name: "Cancelar Espresso (bebida 2)" }).click();
    await expect(guest.getByText("Cancelado", { exact: true })).toBeVisible();
    await host.getByRole("button", { name: /^Preparar Espresso/ }).click();
    await expect(host.getByRole("alert").filter({ hasText: "El estado de la bebida cambió" })).toBeVisible();
    await expect(host.getByRole("button", { name: /^Preparar Espresso/ })).toHaveCount(0);

    await host.getByRole("link", { name: "Ver informes" }).click();
    await expect(host.getByRole("heading", { name: "Informes", exact: true })).toBeVisible();
    const reportParams = new URLSearchParams({
      from: await host.getByLabel("Desde").inputValue(),
      through: await host.getByLabel("Hasta").inputValue(),
    });
    const reportingUrl = `${admin}/api/admin/reporting?${reportParams}`;
    const reportResponse = await host.request.get(reportingUrl);
    expect(reportResponse.status()).toBe(200);
    expect(reportResponse.headers()["cache-control"]).toBe("private, no-store");
    const reportData = await reportResponse.json();
    expect(reportData.report).toMatchObject({
      fulfilledOrders: 1, servedDrinks: 1, timedDrinks: 1,
      history: [{ items: [{ recipeKey: "latte", status: "ready" }, { recipeKey: "espresso", status: "cancelled" }] }],
    });
    expect(JSON.stringify(reportData)).not.toContain("Prueba E5");
    const history = host.getByRole("heading", { name: "Historial anónimo" }).locator("..");
    await expect(history.getByText(/Latte.*Listo/)).toBeVisible();
    await expect(history.getByText(/Espresso.*Cancelado/)).toBeVisible();
    await expect(host.getByText("Prueba E5")).toHaveCount(0);
    expect((await wrong.request.get(reportingUrl)).status()).toBe(401);

    await host.getByRole("link", { name: "Volver al panel" }).click();
    await host.getByRole("button", { name: "Cerrar sesión" }).click();
    await expect(host.getByRole("button", { name: "Iniciar sesión con Google" })).toBeVisible();
    expect((await host.request.get(`${admin}/api/admin/operations`)).status()).toBe(401);
    expect((await host.request.get(reportingUrl)).status()).toBe(401);
  } finally {
    await Promise.all([wrongContext.close(), hostContext.close(), guestContext.close()]);
  }
});
