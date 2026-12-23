import {
  DRINK_KEYS,
  ICE_LEVELS,
  ICE_LEVEL_LABELS_ES,
  SWEETNESS_LEVELS,
  SWEETNESS_LEVEL_LABELS_ES,
  type DrinkKey,
  type IceLevel,
  type SweetnessLevel,
} from "./constants.js";

export type DrinkTemperature = "hot" | "cold";
export type DrinkGroup = "hot" | "cold" | "cold_brew_variation";

export interface DrinkMixerSpec {
  readonly labelEs: string;
  readonly color: string;
  readonly amount: number;
  readonly sparkling: boolean;
}

export type IceCreamFlavor = "chocolate" | "vanilla";

export interface DrinkCustomization {
  iceCream?: IceCreamFlavor;
  sweetness: SweetnessLevel;
  ice: IceLevel;
  extraShot: boolean;
}

export interface DrinkRecipe {
  readonly key: DrinkKey;
  readonly labelEs: string;
  readonly temperature: DrinkTemperature;
  readonly group: DrinkGroup;
  readonly baseCumulativeLevels: readonly [number, number, number];
  readonly hasMilk: boolean;
  readonly allowsIce: boolean;
  readonly allowsExtraShot: boolean;
  readonly foamLabelEs: "Espuma" | "Espuma de café" | "Helado";
  readonly foamColor: string;
  readonly mixer?: DrinkMixerSpec;
}

export interface DrinkLegendSegment {
  readonly id: "coffee" | "middle" | "foam";
  readonly labelEs: string;
  readonly percentage: number;
  readonly swatchColor: string;
}

export interface DrinkVisualLayers {
  readonly cumulativeLevels: readonly [number, number, number];
  readonly middleColor: string;
  readonly foamColor: string;
  readonly iceCubeCount: 0 | 2 | 4 | 6;
  readonly sparkling: boolean;
  readonly legendSegments: readonly DrinkLegendSegment[];
}

export type CustomizationValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

export const TEMPERATURE_LABELS_ES: Record<DrinkTemperature, string> = {
  hot: "Caliente",
  cold: "Frío",
};

export const ICE_CUBE_COUNTS: Record<IceLevel, 0 | 2 | 4 | 6> = {
  none: 0,
  low: 2,
  normal: 4,
  extra: 6,
};

const COFFEE_SWATCH = "#813714";
const DEFAULT_MILK_COLOR = "#ffd898";
const DEFAULT_FOAM_COLOR = "#fffdf5";
const DALGONA_FOAM_COLOR = "#c77128";
const EXTRA_SHOT_LEVEL_LIFT = 10;

export const RECIPES: Record<DrinkKey, DrinkRecipe> = {
  latte: {
    key: "latte",
    labelEs: "Latte",
    temperature: "hot",
    group: "hot",
    baseCumulativeLevels: [22, 78, 78],
    hasMilk: true,
    allowsIce: false,
    allowsExtraShot: true,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  espresso: {
    key: "espresso",
    labelEs: "Espresso",
    temperature: "hot",
    group: "hot",
    baseCumulativeLevels: [22, 22, 22],
    hasMilk: false,
    allowsIce: false,
    allowsExtraShot: true,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  americano: {
    key: "americano",
    labelEs: "Americano",
    temperature: "hot",
    group: "hot",
    baseCumulativeLevels: [72, 72, 72],
    hasMilk: false,
    allowsIce: false,
    allowsExtraShot: true,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  capuchino: {
    key: "capuchino",
    labelEs: "Capuchino",
    temperature: "hot",
    group: "hot",
    baseCumulativeLevels: [30, 62, 82],
    hasMilk: true,
    allowsIce: false,
    allowsExtraShot: true,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  flat_white: {
    key: "flat_white",
    labelEs: "Flat White",
    temperature: "hot",
    group: "hot",
    baseCumulativeLevels: [35, 70, 70],
    hasMilk: true,
    allowsIce: false,
    allowsExtraShot: true,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  viennese_coffee: {
    key: "viennese_coffee",
    labelEs: "Café vienés frío",
    temperature: "cold",
    group: "cold",
    baseCumulativeLevels: [60, 60, 100],
    hasMilk: false,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Helado",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  cold_brew: {
    key: "cold_brew",
    labelEs: "Cold Brew",
    temperature: "cold",
    group: "cold",
    baseCumulativeLevels: [85, 85, 85],
    hasMilk: false,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  dalgona: {
    key: "dalgona",
    labelEs: "Dalgona",
    temperature: "cold",
    group: "cold",
    baseCumulativeLevels: [0, 65, 90],
    hasMilk: true,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Espuma de café",
    foamColor: DALGONA_FOAM_COLOR,
  },
  frappe_pequeno: {
    key: "frappe_pequeno",
    labelEs: "Frappé pequeño",
    temperature: "cold",
    group: "cold",
    baseCumulativeLevels: [30, 70, 85],
    hasMilk: true,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  milk_brew: {
    key: "milk_brew",
    labelEs: "Milk Brew",
    temperature: "cold",
    group: "cold",
    baseCumulativeLevels: [30, 85, 85],
    hasMilk: true,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
  },
  cold_brew_agua_con_gas: {
    key: "cold_brew_agua_con_gas",
    labelEs: "Cold Brew con agua con gas",
    temperature: "cold",
    group: "cold_brew_variation",
    baseCumulativeLevels: [55, 85, 85],
    hasMilk: false,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
    mixer: {
      labelEs: "Agua con gas",
      color: "#a2dfe9",
      amount: 30,
      sparkling: true,
    },
  },
  cold_brew_soda_pomelo: {
    key: "cold_brew_soda_pomelo",
    labelEs: "Cold Brew con soda de pomelo",
    temperature: "cold",
    group: "cold_brew_variation",
    baseCumulativeLevels: [55, 85, 85],
    hasMilk: false,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
    mixer: {
      labelEs: "Soda de pomelo",
      color: "#ff9483",
      amount: 30,
      sparkling: true,
    },
  },
  cold_brew_jugo_naranja: {
    key: "cold_brew_jugo_naranja",
    labelEs: "Cold Brew con jugo de naranja",
    temperature: "cold",
    group: "cold_brew_variation",
    baseCumulativeLevels: [75, 85, 85],
    hasMilk: false,
    allowsIce: true,
    allowsExtraShot: false,
    foamLabelEs: "Espuma",
    foamColor: DEFAULT_FOAM_COLOR,
    mixer: {
      labelEs: "Jugo de naranja",
      color: "#ffb12e",
      amount: 10,
      sparkling: false,
    },
  },
};

export const RECIPE_LIST: readonly DrinkRecipe[] = DRINK_KEYS.map(
  (key) => RECIPES[key],
);

export function getRecipe(key: DrinkKey): DrinkRecipe {
  return RECIPES[key];
}

export function getRecipesByTemperature(
  temperature: DrinkTemperature,
): readonly DrinkRecipe[] {
  return RECIPE_LIST.filter((recipe) => recipe.temperature === temperature);
}

export function stepRecipeInTemperature(
  currentKey: DrinkKey,
  delta: -1 | 1,
): DrinkKey {
  const current = getRecipe(currentKey);
  const groupRecipes = getRecipesByTemperature(current.temperature);
  const index = groupRecipes.findIndex((recipe) => recipe.key === currentKey);
  const nextIndex = (index + delta + groupRecipes.length) % groupRecipes.length;
  return groupRecipes[nextIndex]?.key ?? currentKey;
}

export function getDefaultCustomization(key: DrinkKey): DrinkCustomization {
  const recipe = getRecipe(key);
  return {
    sweetness: "low",
    ice: recipe.allowsIce ? "normal" : "none",
    extraShot: false,
  };
}

export function validateDrinkCustomization(
  key: DrinkKey,
  customization: DrinkCustomization,
): CustomizationValidationResult {
  const recipe = RECIPES[key];
  if (!recipe) {
    return { valid: false, reason: "Receta desconocida." };
  }
  if (customization.iceCream !== undefined &&
      (key !== "viennese_coffee" || !["chocolate", "vanilla"].includes(customization.iceCream))) {
    return { valid: false, reason: "Helado no válido para esta receta." };
  }
  if (!SWEETNESS_LEVELS.includes(customization.sweetness)) {
    return { valid: false, reason: "Nivel de dulzor no válido." };
  }
  if (!ICE_LEVELS.includes(customization.ice)) {
    return { valid: false, reason: "Nivel de hielo no válido." };
  }
  if (!recipe.allowsIce && customization.ice !== "none") {
    return {
      valid: false,
      reason: "Las bebidas calientes no admiten selección de hielo.",
    };
  }
  if (!recipe.allowsExtraShot && customization.extraShot) {
    return {
      valid: false,
      reason: "Esta receta no admite shot extra.",
    };
  }
  return { valid: true };
}

export function computeDrinkVisualLayers(
  key: DrinkKey,
  customization: Pick<DrinkCustomization, "ice" | "extraShot">,
): DrinkVisualLayers {
  const recipe = getRecipe(key);
  const lift =
    recipe.allowsExtraShot && customization.extraShot
      ? EXTRA_SHOT_LEVEL_LIFT
      : 0;
  const [baseCoffee, baseMiddle, baseFoam] = recipe.baseCumulativeLevels;
  const cumulativeLevels: readonly [number, number, number] = [
    baseCoffee + lift,
    baseMiddle + lift,
    baseFoam + lift,
  ];

  const [coffeeHeight, middleHeight, foamHeight] = cumulativeLevels;
  const middleColor = recipe.mixer?.color ?? DEFAULT_MILK_COLOR;
  const middleLabel = recipe.mixer?.labelEs ?? "Leche";

  const rawSegments: readonly DrinkLegendSegment[] = [
    {
      id: "coffee",
      labelEs: "Café",
      percentage: coffeeHeight,
      swatchColor: COFFEE_SWATCH,
    },
    {
      id: "middle",
      labelEs: middleLabel,
      percentage: middleHeight - coffeeHeight,
      swatchColor: middleColor,
    },
    {
      id: "foam",
      labelEs: recipe.foamLabelEs,
      percentage: foamHeight - middleHeight,
      swatchColor: recipe.foamColor,
    },
  ];

  return {
    cumulativeLevels,
    middleColor,
    foamColor: recipe.foamColor,
    iceCubeCount: recipe.allowsIce ? ICE_CUBE_COUNTS[customization.ice] : 0,
    sparkling: Boolean(recipe.mixer?.sparkling),
    legendSegments: rawSegments.filter((segment) => segment.percentage > 0),
  };
}

export function formatCustomizationSummaryEs(
  key: DrinkKey,
  customization: DrinkCustomization,
): string {
  const recipe = getRecipe(key);
  const parts: string[] = [];

  if (customization.sweetness === "none") {
    parts.push(SWEETNESS_LEVEL_LABELS_ES.none);
  } else {
    parts.push(`${SWEETNESS_LEVEL_LABELS_ES[customization.sweetness]} azúcar`);
  }

  if (recipe.allowsIce) {
    if (customization.ice === "none") {
      parts.push(ICE_LEVEL_LABELS_ES.none);
    } else {
      parts.push(`Hielo ${ICE_LEVEL_LABELS_ES[customization.ice].toLowerCase()}`);
    }
  }

  if (recipe.allowsExtraShot && customization.extraShot) {
    parts.push("Shot extra");
  }

  if (key === "viennese_coffee" && customization.iceCream) {
    parts.push(customization.iceCream === "vanilla" ? "Helado de vainilla" : "Helado de chocolate");
  }

  if (recipe.hasMilk) {
    parts.push("Leche sin lactosa");
  }

  return parts.join(" · ");
}
