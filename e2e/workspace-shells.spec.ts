import { expect, test } from "@playwright/test";

const VIEWPORTS = [
  { name: "320px", width: 320, height: 640 },
  { name: "390px", width: 390, height: 844 },
];

test("renders guest and admin shells independently in separate browser contexts", async ({
  browser,
}) => {
  const guestContext = await browser.newContext();
  const adminContext = await browser.newContext();

  try {
    const guestPage = await guestContext.newPage();
    const adminPage = await adminContext.newPage();

    const guestErrors: string[] = [];
    const adminErrors: string[] = [];
    guestPage.on("pageerror", (err) => guestErrors.push(err.message));
    adminPage.on("pageerror", (err) => adminErrors.push(err.message));

    for (const vp of VIEWPORTS) {
      await guestPage.setViewportSize({ width: vp.width, height: vp.height });
      await guestPage.goto("http://127.0.0.1:3100");
      await expect(guestPage).toHaveTitle("Carta | Coffee Please");
      await expect(guestPage.locator("html")).toHaveAttribute("lang", "es");
      await expect(
        guestPage.getByRole("heading", { level: 1, name: "Carta de hoy" }),
      ).toBeVisible();
      await expect(guestPage.getByText("Servicio cerrado")).toBeVisible();

      const guestOverflow = await guestPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(guestOverflow, `guest overflow at ${vp.name}`).toBe(false);

      await adminPage.setViewportSize({ width: vp.width, height: vp.height });
      await adminPage.goto("http://127.0.0.1:3101");
      await expect(adminPage).toHaveTitle("Barra | Coffee Please");
      await expect(adminPage.locator("html")).toHaveAttribute("lang", "es");
      await expect(
        adminPage.getByRole("heading", { level: 1, name: "Panel de servicio" }),
      ).toBeVisible();
      await expect(adminPage.getByText("Servicio cerrado")).toBeVisible();

      const adminOverflow = await adminPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(adminOverflow, `admin overflow at ${vp.name}`).toBe(false);
    }

    const guestHtml = await guestPage.content();
    const adminHtml = await adminPage.content();
    expect(guestHtml).not.toContain("__COFFEE_PLEASE_SERVER_ONLY_BOUNDARY__");
    expect(adminHtml).not.toContain("__COFFEE_PLEASE_SERVER_ONLY_BOUNDARY__");
    expect(guestErrors).toEqual([]);
    expect(adminErrors).toEqual([]);
  } finally {
    await guestContext.close();
    await adminContext.close();
  }
});
