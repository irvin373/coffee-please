import type { DrinkKey } from "./constants.js";
import type { DrinkCustomization } from "./recipes.js";

export interface LocalCartItem {
  readonly id: string;
  readonly recipeKey: DrinkKey;
  readonly customization: DrinkCustomization;
}

function cloneCustomization(
  customization: DrinkCustomization,
): DrinkCustomization {
  return {
    sweetness: customization.sweetness,
    ice: customization.ice,
    extraShot: customization.extraShot,
    ...(customization.iceCream ? { iceCream: customization.iceCream } : {}),
  };
}

export function addCartItem(
  items: readonly LocalCartItem[],
  id: string,
  recipeKey: DrinkKey,
  customization: DrinkCustomization,
): LocalCartItem[] {
  return [
    ...items,
    {
      id,
      recipeKey,
      customization: cloneCustomization(customization),
    },
  ];
}

export function updateCartItem(
  items: readonly LocalCartItem[],
  itemId: string,
  recipeKey: DrinkKey,
  customization: DrinkCustomization,
): LocalCartItem[] {
  return items.map((item) =>
    item.id === itemId
      ? {
          id: item.id,
          recipeKey,
          customization: cloneCustomization(customization),
        }
      : item,
  );
}

export function removeCartItem(
  items: readonly LocalCartItem[],
  itemId: string,
): LocalCartItem[] {
  return items.filter((item) => item.id !== itemId);
}
