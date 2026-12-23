import { describe, expect, it } from "vitest";
import {
  DRINK_KEYS,
  ICE_CUBE_COUNTS,
  RECIPES,
  RECIPE_LIST,
  addCartItem,
  computeDrinkVisualLayers,
  formatCustomizationSummaryEs,
  getDefaultCustomization,
  getRecipe,
  getRecipesByTemperature,
  removeCartItem,
  stepRecipeInTemperature,
  updateCartItem,
  validateDrinkCustomization,
  type DrinkCustomization,
  type DrinkKey,
} from "../index.js";

describe("@coffee-please/domain 12-recipe menu contract", () => {
  it("defines all 12 recipes in exact DRINK_KEYS order with Spanish labels and groups", () => {
    expect(RECIPE_LIST.map((r) => r.key)).toEqual(DRINK_KEYS);

    const expected: Array<[DrinkKey, string, "hot" | "cold", string, boolean, boolean, boolean]> = [
      ["latte", "Latte", "hot", "hot", true, false, true],
      ["espresso", "Espresso", "hot", "hot", false, false, true],
      ["americano", "Americano", "hot", "hot", false, false, true],
      ["capuchino", "Capuchino", "hot", "hot", true, false, true],
      ["flat_white", "Flat White", "hot", "hot", true, false, true],
      ["cold_brew", "Cold Brew", "cold", "cold", false, true, false],
      ["dalgona", "Dalgona", "cold", "cold", true, true, false],
      ["frappe_pequeno", "Frappé pequeño", "cold", "cold", true, true, false],
      ["milk_brew", "Milk Brew", "cold", "cold", true, true, false],
      [
        "cold_brew_agua_con_gas",
        "Cold Brew con agua con gas",
        "cold",
        "cold_brew_variation",
        false,
        true,
        false,
      ],
      [
        "cold_brew_soda_pomelo",
        "Cold Brew con soda de pomelo",
        "cold",
        "cold_brew_variation",
        false,
        true,
        false,
      ],
      [
        "cold_brew_jugo_naranja",
        "Cold Brew con jugo de naranja",
        "cold",
        "cold_brew_variation",
        false,
        true,
        false,
      ],
    ];

    for (const [key, labelEs, temperature, group, hasMilk, allowsIce, allowsExtraShot] of expected) {
      const recipe = getRecipe(key);
      expect(RECIPES[key]).toBe(recipe);
      expect(recipe.labelEs).toBe(labelEs);
      expect(recipe.temperature).toBe(temperature);
      expect(recipe.group).toBe(group);
      expect(recipe.hasMilk).toBe(hasMilk);
      expect(recipe.allowsIce).toBe(allowsIce);
      expect(recipe.allowsExtraShot).toBe(allowsExtraShot);
    }
  });

  it("partitions 5 hot and 7 cold recipes and wraps prev/next within each temperature", () => {
    const hot = getRecipesByTemperature("hot");
    const cold = getRecipesByTemperature("cold");

    expect(hot.map((r) => r.key)).toEqual([
      "latte",
      "espresso",
      "americano",
      "capuchino",
      "flat_white",
    ]);
    expect(cold.map((r) => r.key)).toEqual([
      "cold_brew",
      "dalgona",
      "frappe_pequeno",
      "milk_brew",
      "cold_brew_agua_con_gas",
      "cold_brew_soda_pomelo",
      "cold_brew_jugo_naranja",
      "viennese_coffee",
    ]);

    expect(stepRecipeInTemperature("latte", -1)).toBe("flat_white");
    expect(stepRecipeInTemperature("flat_white", 1)).toBe("latte");
    expect(stepRecipeInTemperature("cold_brew", -1)).toBe("viennese_coffee");
    expect(stepRecipeInTemperature("viennese_coffee", 1)).toBe("cold_brew");
  });

  it("provides fresh non-aliased default customizations per recipe temperature", () => {
    const hotDefault = getDefaultCustomization("capuchino");
    const coldDefault = getDefaultCustomization("cold_brew");

    expect(hotDefault).toEqual({ sweetness: "low", ice: "none", extraShot: false });
    expect(coldDefault).toEqual({ sweetness: "low", ice: "normal", extraShot: false });

    hotDefault.sweetness = "high";
    expect(getDefaultCustomization("capuchino").sweetness).toBe("low");
  });

  it("validates customization constraints against the shared recipe definition", () => {
    expect(
      validateDrinkCustomization("latte", {
        sweetness: "medium",
        ice: "none",
        extraShot: true,
      }),
    ).toEqual({ valid: true });

    expect(
      validateDrinkCustomization("latte", {
        sweetness: "low",
        ice: "normal",
        extraShot: false,
      }),
    ).toEqual({
      valid: false,
      reason: "Las bebidas calientes no admiten selección de hielo.",
    });

    expect(
      validateDrinkCustomization("cold_brew", {
        sweetness: "none",
        ice: "extra",
        extraShot: true,
      }),
    ).toEqual({
      valid: false,
      reason: "Esta receta no admite shot extra.",
    });
  });

  it("computes cumulative heights, non-zero Spanish legend segments, 0/2/4/6 ice cubes, and sparkling flags", () => {
    expect(ICE_CUBE_COUNTS).toEqual({
      none: 0,
      low: 2,
      normal: 4,
      extra: 6,
    });

    // docs/stack.md example: 30/62/82 draws 30% coffee, 32% milk and 20% foam
    const capuchino = computeDrinkVisualLayers("capuchino", {
      ice: "none",
      extraShot: false,
    });
    expect(capuchino.cumulativeLevels).toEqual([30, 62, 82]);
    expect(capuchino.iceCubeCount).toBe(0);
    expect(capuchino.sparkling).toBe(false);
    expect(capuchino.legendSegments.map((s) => `${s.labelEs} ${s.percentage}%`)).toEqual([
      "Café 30%",
      "Leche 32%",
      "Espuma 20%",
    ]);

    // Extra shot lifts cumulative surfaces by +10% (40% coffee, 32% milk, 20% foam)
    const capuchinoExtra = computeDrinkVisualLayers("capuchino", {
      ice: "none",
      extraShot: true,
    });
    expect(capuchinoExtra.cumulativeLevels).toEqual([40, 72, 92]);
    expect(capuchinoExtra.legendSegments.map((s) => `${s.labelEs} ${s.percentage}%`)).toEqual([
      "Café 40%",
      "Leche 32%",
      "Espuma 20%",
    ]);

    // Dalgona: 0/65/90 -> 65% Leche, 25% Espuma de café
    const dalgona = computeDrinkVisualLayers("dalgona", {
      ice: "extra",
      extraShot: false,
    });
    expect(dalgona.cumulativeLevels).toEqual([0, 65, 90]);
    expect(dalgona.iceCubeCount).toBe(6);
    expect(dalgona.legendSegments.map((s) => `${s.labelEs} ${s.percentage}%`)).toEqual([
      "Leche 65%",
      "Espuma de café 25%",
    ]);

    // Carbonated Cold Brew variants have sparkling bubbles; orange juice variant does not
    const sparklingWater = computeDrinkVisualLayers("cold_brew_agua_con_gas", {
      ice: "low",
      extraShot: false,
    });
    expect(sparklingWater.cumulativeLevels).toEqual([55, 85, 85]);
    expect(sparklingWater.iceCubeCount).toBe(2);
    expect(sparklingWater.sparkling).toBe(true);
    expect(sparklingWater.legendSegments.map((s) => `${s.labelEs} ${s.percentage}%`)).toEqual([
      "Café 55%",
      "Agua con gas 30%",
    ]);

    const grapefruitSoda = computeDrinkVisualLayers("cold_brew_soda_pomelo", {
      ice: "normal",
      extraShot: false,
    });
    expect(grapefruitSoda.sparkling).toBe(true);
    expect(grapefruitSoda.iceCubeCount).toBe(4);
    expect(grapefruitSoda.legendSegments.map((s) => `${s.labelEs} ${s.percentage}%`)).toEqual([
      "Café 55%",
      "Soda de pomelo 30%",
    ]);

    const orangeJuice = computeDrinkVisualLayers("cold_brew_jugo_naranja", {
      ice: "none",
      extraShot: false,
    });
    expect(orangeJuice.sparkling).toBe(false);
    expect(orangeJuice.iceCubeCount).toBe(0);
    expect(orangeJuice.legendSegments.map((s) => `${s.labelEs} ${s.percentage}%`)).toEqual([
      "Café 75%",
      "Jugo de naranja 10%",
    ]);
  });

  it("formats Spanish customization summaries consistently across hot, cold, and milk recipes", () => {
    expect(
      formatCustomizationSummaryEs("latte", {
        sweetness: "low",
        ice: "none",
        extraShot: true,
      }),
    ).toBe("Poco azúcar · Shot extra · Leche sin lactosa");

    expect(
      formatCustomizationSummaryEs("espresso", {
        sweetness: "none",
        ice: "none",
        extraShot: false,
      }),
    ).toBe("Sin azúcar");

    expect(
      formatCustomizationSummaryEs("cold_brew_soda_pomelo", {
        sweetness: "high",
        ice: "extra",
        extraShot: false,
      }),
    ).toBe("Alto azúcar · Hielo extra");

    expect(
      formatCustomizationSummaryEs("milk_brew", {
        sweetness: "medium",
        ice: "none",
        extraShot: false,
      }),
    ).toBe("Medio azúcar · Sin hielo · Leche sin lactosa");
  });
});

describe("@coffee-please/domain independent local cart operations", () => {
  it("keeps two copies of the same recipe independent on add, edit, and remove", () => {
    const sharedInput: DrinkCustomization = {
      sweetness: "low",
      ice: "none",
      extraShot: false,
    };

    const withFirst = addCartItem([], "item-1", "latte", sharedInput);
    const withSecond = addCartItem(withFirst, "item-2", "latte", sharedInput);

    // Mutating caller object must never mutate stored cart copies
    sharedInput.sweetness = "high";
    expect(withSecond[0]?.customization.sweetness).toBe("low");
    expect(withSecond[1]?.customization.sweetness).toBe("low");

    const editedSecond = updateCartItem(withSecond, "item-2", "latte", {
      sweetness: "high",
      ice: "none",
      extraShot: true,
    });

    expect(editedSecond).toHaveLength(2);
    expect(editedSecond[0]).toEqual({
      id: "item-1",
      recipeKey: "latte",
      customization: { sweetness: "low", ice: "none", extraShot: false },
    });
    expect(editedSecond[1]).toEqual({
      id: "item-2",
      recipeKey: "latte",
      customization: { sweetness: "high", ice: "none", extraShot: true },
    });

    const afterRemoveFirst = removeCartItem(editedSecond, "item-1");
    expect(afterRemoveFirst).toEqual([
      {
        id: "item-2",
        recipeKey: "latte",
        customization: { sweetness: "high", ice: "none", extraShot: true },
      },
    ]);
  });
});
