import { describe, expect, it } from "vitest";
import {
  addCartItem,
  formatCustomizationSummaryEs,
  getRecipesByTemperature,
  validateOrderCheckoutInput,
  type DrinkCustomization,
  type DrinkKey,
} from "../index.js";

describe("Viennese coffee", () => {
  it("keeps each ice cream choice from the cold menu through checkout", () => {
    const key = "viennese_coffee" as DrinkKey;
    expect(getRecipesByTemperature("cold").map((recipe) => recipe.key)).toContain(key);

    for (const iceCream of ["chocolate", "vanilla"] as const) {
      const customization = {
        sweetness: "low",
        ice: "normal",
        extraShot: false,
        iceCream,
      } as DrinkCustomization;
      const items = addCartItem([], "item-1", key, customization);
      expect(items[0]?.customization).toMatchObject({ iceCream });
      expect(formatCustomizationSummaryEs(key, customization).toLowerCase()).toContain(
        iceCream === "vanilla" ? "vainilla" : "chocolate",
      );
      const checkout = validateOrderCheckoutInput({ pickupName: "Alex", items });
      expect(checkout.valid).toBe(true);
      if (checkout.valid) {
        expect(checkout.value.items[0]?.customization).toMatchObject({ iceCream });
      }
    }
  });
});
