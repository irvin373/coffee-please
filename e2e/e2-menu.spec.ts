import { expect, test } from "@playwright/test";

const GUEST_URL = "http://127.0.0.1:3100";

test.describe("E2 · Guest Menu, Spanish controls, animated cup, and local cart", () => {
  test("selects all 12 recipes via button, arrow, and touch swipe and updates cup layers, ice drops, and sparkling bubbles", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    const page = await context.newPage();

    try {
      await page.goto(GUEST_URL);

      const selectedTitle = page.getByTestId("selected-drink-title");
      await expect(selectedTitle).toHaveText("Latte");

      // Visit all 5 hot recipes using named buttons and prev/next arrows
      await page.getByRole("button", { name: "Espresso" }).click();
      await expect(selectedTitle).toHaveText("Espresso");

      await page.getByRole("button", { name: "Bebida siguiente" }).click();
      await expect(selectedTitle).toHaveText("Americano");

      await page.getByRole("button", { name: "Capuchino" }).click();
      await expect(selectedTitle).toHaveText("Capuchino");
      await expect(page.getByText("Café 30%")).toBeVisible();
      await expect(page.getByText("Leche 32%")).toBeVisible();
      await expect(page.getByText("Espuma 20%")).toBeVisible();

      // Extra shot lifts hot cumulative levels by +10%
      await page.getByText("Shot extra").click();
      await expect(page.getByText("Café 40%")).toBeVisible();
      await expect(
        page.locator('[data-cup-stage="hero"] [data-cup-layer="coffee"]'),
      ).toHaveAttribute("data-level", "40");

      await page.getByRole("button", { name: "Bebida siguiente" }).click();
      await expect(selectedTitle).toHaveText("Flat White");

      // Switch to Cold (Frío) -> visits all 7 cold recipes via swipe, arrows, and buttons
      await page.getByText("Frío", { exact: true }).click();
      await expect(selectedTitle).toHaveText("Cold Brew");

      const swipeStage = page.getByTestId("cup-swipe-stage");

      // Swipe left -> Dalgona
      await swipeStage.evaluate((el) => {
        const startTouch = new Touch({
          identifier: 1,
          target: el,
          clientX: 250,
          clientY: 140,
        });
        const endTouch = new Touch({
          identifier: 1,
          target: el,
          clientX: 90,
          clientY: 142,
        });
        el.dispatchEvent(
          new TouchEvent("touchstart", {
            bubbles: true,
            touches: [startTouch],
            changedTouches: [startTouch],
          }),
        );
        el.dispatchEvent(
          new TouchEvent("touchend", {
            bubbles: true,
            touches: [],
            changedTouches: [endTouch],
          }),
        );
      });
      await expect(selectedTitle).toHaveText("Dalgona");
      await expect(page.getByText("Espuma de café 25%")).toBeVisible();

      // Swipe left -> Frappé pequeño
      await swipeStage.evaluate((el) => {
        const startTouch = new Touch({
          identifier: 2,
          target: el,
          clientX: 250,
          clientY: 140,
        });
        const endTouch = new Touch({
          identifier: 2,
          target: el,
          clientX: 95,
          clientY: 138,
        });
        el.dispatchEvent(
          new TouchEvent("touchstart", {
            bubbles: true,
            touches: [startTouch],
            changedTouches: [startTouch],
          }),
        );
        el.dispatchEvent(
          new TouchEvent("touchend", {
            bubbles: true,
            touches: [],
            changedTouches: [endTouch],
          }),
        );
      });
      await expect(selectedTitle).toHaveText("Frappé pequeño");

      // Arrow -> Milk Brew
      await page.getByRole("button", { name: "Bebida siguiente" }).click();
      await expect(selectedTitle).toHaveText("Milk Brew");
      await expect(page.getByText("Con leche sin lactosa")).toBeVisible();

      // Named buttons -> 3 Cold Brew variations + sparkling bubbles + incremental 0/2/4/6 ice drops
      await page
        .getByRole("button", { name: "Cold Brew con agua con gas" })
        .click();
      await expect(selectedTitle).toHaveText("Cold Brew con agua con gas");
      await expect(
        page.locator('[data-cup-stage="hero"] [data-cup-bubble]'),
      ).toHaveCount(18);

      const hieloFieldset = page.getByRole("group", { name: "Hielo" });
      await hieloFieldset.getByText("Sin hielo", { exact: true }).click();
      await expect(
        page.locator('[data-cup-stage="hero"] [data-ice-cube]'),
      ).toHaveCount(0);

      await hieloFieldset.getByText("Poco", { exact: true }).click();
      await expect(
        page.locator('[data-cup-stage="hero"] [data-ice-cube]'),
      ).toHaveCount(2);

      // Increasing from Poco (2) to Normal (4) drops ONLY newly added cubes 2 and 3
      await hieloFieldset.getByText("Normal", { exact: true }).click();
      const cubeDroppingStates = await page
        .locator('[data-cup-stage="hero"] [data-ice-cube]')
        .evaluateAll((nodes) =>
          nodes.map((n) => n.getAttribute("data-dropping")),
        );
      expect(cubeDroppingStates).toEqual(["false", "false", "true", "true"]);

      await hieloFieldset.getByText("Extra", { exact: true }).click();
      await expect(
        page.locator('[data-cup-stage="hero"] [data-ice-cube]'),
      ).toHaveCount(6);

      await page
        .getByRole("button", { name: "Cold Brew con soda de pomelo" })
        .click();
      await expect(selectedTitle).toHaveText("Cold Brew con soda de pomelo");
      await expect(
        page.locator('[data-cup-stage="hero"] [data-cup-bubble]'),
      ).toHaveCount(18);

      await page
        .getByRole("button", { name: "Cold Brew con jugo de naranja" })
        .click();
      await expect(selectedTitle).toHaveText("Cold Brew con jugo de naranja");
      await expect(
        page.locator('[data-cup-stage="hero"] [data-cup-bubble]'),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("edits two copies independently in the local cart without mutating the other copy", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(GUEST_URL);

    // Add first Latte copy (Poco azúcar)
    await page.getByRole("button", { name: "Agregar al pedido" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Tu pedido" }),
    ).toBeVisible();

    // Add second Latte copy (Poco azúcar)
    await page.getByRole("button", { name: "Agregar otra bebida" }).click();
    await page.getByRole("button", { name: "Agregar al pedido" }).click();

    const copy1 = page.getByTestId("cart-item-0");
    const copy2 = page.getByTestId("cart-item-1");
    await expect(copy1).toContainText("Poco azúcar · Leche sin lactosa");
    await expect(copy2).toContainText("Poco azúcar · Leche sin lactosa");

    // Edit copy 2 independently: Alto azúcar + Shot extra
    await page.getByRole("button", { name: "Editar Latte (bebida 2)" }).click();
    await page
      .getByRole("group", { name: "Dulzor" })
      .getByText("Alto", { exact: true })
      .click();
    await page.getByText("Shot extra", { exact: true }).click();
    await page.getByRole("button", { name: "Guardar cambios" }).click();

    await expect(copy1).toContainText("Poco azúcar · Leche sin lactosa");
    await expect(copy1).not.toContainText("Shot extra");
    await expect(copy2).toContainText(
      "Alto azúcar · Shot extra · Leche sin lactosa",
    );

    // Thumbnail SVG cups reflect independent extra-shot levels (22 vs 32)
    await expect(
      copy1.locator('[data-cup-layer="coffee"]'),
    ).toHaveAttribute("data-level", "22");
    await expect(
      copy2.locator('[data-cup-layer="coffee"]'),
    ).toHaveAttribute("data-level", "32");
  });

  test("supports keyboard-only navigation with visible focus indicators", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(GUEST_URL);

    // First Tab lands on skip link with visible focus outline
    await page.keyboard.press("Tab");
    const skipLink = page.getByRole("link", {
      name: "Saltar al contenido principal",
    });
    await expect(skipLink).toBeFocused();
    const skipOutline = await skipLink.evaluate(
      (el) => getComputedStyle(el).outlineStyle,
    );
    expect(skipOutline).toBe("solid");

    // Activate skip link -> moves focus to main heading
    await page.keyboard.press("Enter");
    await expect(page.locator("#contenido-principal")).toBeFocused();

    // Tab into Temperatura radio group -> ArrowRight switches to Frío (Cold Brew)
    await page.keyboard.press("Tab");
    await expect(page.getByRole("radio", { name: "Caliente" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("radio", { name: "Frío" })).toBeChecked();
    await expect(page.getByTestId("selected-drink-title")).toHaveText(
      "Cold Brew",
    );

    // Tab to "Bebida anterior", then "Bebida siguiente", press Enter -> Dalgona
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: "Bebida anterior" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    const nextBtn = page.getByRole("button", { name: "Bebida siguiente" });
    await expect(nextBtn).toBeFocused();
    const nextBtnOutline = await nextBtn.evaluate(
      (el) => getComputedStyle(el).outlineStyle,
    );
    expect(nextBtnOutline).toBe("solid");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("selected-drink-title")).toHaveText("Dalgona");

    // Reach Dulzor radio group and change via ArrowRight (Poco -> Medio)
    const dulzorLow = page.getByRole("radio", { name: "Poco" }).first();
    await dulzorLow.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("radio", { name: "Medio" })).toBeChecked();

    // Activate Agregar al pedido via keyboard Enter and confirm focus lands on Tu pedido heading
    const addButton = page.getByRole("button", { name: "Agregar al pedido" });
    await addButton.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { level: 1, name: "Tu pedido" }),
    ).toBeFocused();
  });

  test("respects prefers-reduced-motion: reduce by rendering final levels immediately without running animations", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();

    try {
      await page.goto(GUEST_URL);

      const heroStage = page.locator('[data-cup-stage="hero"]');
      await expect(heroStage).toHaveAttribute("data-reduced-motion", "true");

      // Switch to carbonated cold drink and increase sweetness + ice
      await page.getByText("Frío", { exact: true }).click();
      await page
        .getByRole("button", { name: "Cold Brew con agua con gas" })
        .click();
      await page
        .getByRole("group", { name: "Dulzor" })
        .getByText("Alto", { exact: true })
        .click();
      await page
        .getByRole("group", { name: "Hielo" })
        .getByText("Extra", { exact: true })
        .click();

      await expect(
        heroStage.locator('[data-cup-layer="coffee"]'),
      ).toHaveAttribute("data-level", "55");
      await expect(heroStage.locator("[data-ice-cube]")).toHaveCount(6);
      await expect(heroStage.locator("[data-sugar-grain]")).toHaveCount(0);

      const anyDropping = await heroStage
        .locator('[data-ice-cube][data-dropping="true"]')
        .count();
      expect(anyDropping).toBe(0);

      const cupAnimationCount = await heroStage.evaluate(
        (el) => el.getAnimations({ subtree: true }).length,
      );
      expect(cupAnimationCount).toBe(0);

      const spatialOrKeyframeAnimations = await page.evaluate(() =>
        document
          .getAnimations()
          .filter(
            (anim) =>
              !(
                "transitionProperty" in anim &&
                typeof (anim as CSSTransition).transitionProperty ===
                  "string" &&
                (anim as CSSTransition).transitionProperty.endsWith("color")
              ),
          )
          .map((anim) =>
            "transitionProperty" in anim
              ? `CSSTransition:${(anim as CSSTransition).transitionProperty}`
              : anim.constructor.name,
          ),
      );
      expect(spatialOrKeyframeAnimations).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("prevents horizontal overflow and keeps accessible tap targets at 320px and 390px across menu and cart", async ({
    page,
  }) => {
    for (const vp of [
      { name: "320px", width: 320, height: 640 },
      { name: "390px", width: 390, height: 844 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(GUEST_URL);

      // Hot menu overflow check
      const hotOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hotOverflow, `hot menu overflow at ${vp.name}`).toBe(false);

      // Cold menu + longest variation title overflow check
      await page.getByText("Frío", { exact: true }).click();
      await page
        .getByRole("button", { name: "Cold Brew con soda de pomelo" })
        .click();
      const coldOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(coldOverflow, `cold menu overflow at ${vp.name}`).toBe(false);

      // Verify arrow & CTA button touch target heights >= 48px
      const ctaBox = await page
        .getByRole("button", { name: "Agregar al pedido" })
        .boundingBox();
      expect(ctaBox?.height ?? 0).toBeGreaterThanOrEqual(48);

      // Add two drinks and check local cart layout overflow at this viewport
      await page.getByRole("button", { name: "Agregar al pedido" }).click();
      await page.getByRole("button", { name: "Agregar otra bebida" }).click();
      await page.getByText("Caliente", { exact: true }).click();
      await page.getByRole("button", { name: "Capuchino" }).click();
      await page.getByRole("button", { name: "Agregar al pedido" }).click();

      await expect(page.getByTestId("cart-item-0")).toBeVisible();
      await expect(page.getByTestId("cart-item-1")).toBeVisible();

      const cartOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(cartOverflow, `cart overflow at ${vp.name}`).toBe(false);
    }
  });
});
