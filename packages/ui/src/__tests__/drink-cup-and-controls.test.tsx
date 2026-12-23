import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DrinkCup,
  DrinkLegend,
  SegmentedRadioGroup,
  ToggleCheckboxPill,
  computeCupSurfaceY,
} from "../index.js";

function mockMatchMedia(initialReducedMotion: boolean) {
  let currentMatches = initialReducedMotion;
  const listeners = new Set<() => void>();

  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      get matches() {
        return query.includes("prefers-reduced-motion: reduce")
          ? currentMatches
          : false;
      },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn((_event: string, cb: () => void) => {
        listeners.add(cb);
      }),
      removeEventListener: vi.fn((_event: string, cb: () => void) => {
        listeners.delete(cb);
      }),
      dispatchEvent: vi.fn(),
    })),
  });

  return {
    setReducedMotion(next: boolean) {
      currentMatches = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DrinkCup and DrinkLegend", () => {
  it("renders cumulative SVG ingredient layers in back-to-front painter order and Spanish legend", () => {
    mockMatchMedia(false);

    const { container } = render(
      <div>
        <DrinkCup
          recipeKey="capuchino"
          temperature="hot"
          cumulativeLevels={[30, 62, 82]}
          middleColor="#ffd898"
          foamColor="#fffdf5"
          iceCubeCount={0}
          sparkling={false}
          sweetnessGrainBurst={0}
          interactive={true}
        />
        <DrinkLegend
          segments={[
            { id: "coffee", labelEs: "Café", percentage: 30, swatchColor: "#813714" },
            { id: "middle", labelEs: "Leche", percentage: 32, swatchColor: "#ffd898" },
            { id: "foam", labelEs: "Espuma", percentage: 20, swatchColor: "#fffdf5" },
          ]}
        />
      </div>,
    );

    const layers = Array.from(container.querySelectorAll("[data-cup-layer]"));
    // Painter order must be foam -> middle -> coffee so lower cumulative layers paint in front
    expect(layers.map((el) => el.getAttribute("data-cup-layer"))).toEqual([
      "foam",
      "middle",
      "coffee",
    ]);
    expect(layers.map((el) => el.getAttribute("data-level"))).toEqual([
      "82",
      "62",
      "30",
    ]);
    expect((layers[2] as HTMLElement).style.transform).toBe(
      `translateY(${computeCupSurfaceY(30)}px)`,
    );

    // Hot interactive cup includes mug handle and steam, no ice cubes or bubbles
    expect(container.querySelector("[data-cup-handle]")).not.toBeNull();
    expect(container.querySelector("[data-cup-steam]")).not.toBeNull();
    expect(container.querySelectorAll("[data-ice-cube]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-cup-bubble]")).toHaveLength(0);

    expect(screen.getByText("Café 30%")).toBeInTheDocument();
    expect(screen.getByText("Leche 32%")).toBeInTheDocument();
    expect(screen.getByText("Espuma 20%")).toBeInTheDocument();
  });

  it("shows 0/2/4/6 ice cubes, drops only newly added cubes, and renders bubbles on carbonated variants", () => {
    mockMatchMedia(false);

    const baseProps = {
      recipeKey: "cold_brew_agua_con_gas",
      temperature: "cold" as const,
      cumulativeLevels: [55, 85, 85] as const,
      middleColor: "#a2dfe9",
      foamColor: "#fffdf5",
      sparkling: true,
      sweetnessGrainBurst: 1,
      interactive: true,
    };

    const { container, rerender } = render(
      <DrinkCup {...baseProps} iceCubeCount={2} />,
    );

    expect(container.querySelector("[data-cup-handle]")).toBeNull();
    expect(container.querySelectorAll("[data-cup-bubble]")).toHaveLength(18);
    expect(container.querySelectorAll("[data-ice-cube]")).toHaveLength(2);

    // Unrelated change (sweetness only) must NOT mark existing cubes as dropping
    rerender(
      <DrinkCup {...baseProps} iceCubeCount={2} sweetnessGrainBurst={2} />,
    );
    const sugarGrain = container.querySelector("[data-sugar-grain]");
    expect(sugarGrain).not.toBeNull();
    expect(sugarGrain?.parentElement).toHaveClass("bottom-0");
    const cubesAfterSweetness = Array.from(
      container.querySelectorAll("[data-ice-cube]"),
    );
    expect(
      cubesAfterSweetness.map((c) => c.getAttribute("data-dropping")),
    ).toEqual(["false", "false"]);

    // Increasing ice from 2 (Poco) to 4 (Normal) drops ONLY cubes 2 and 3
    rerender(
      <DrinkCup {...baseProps} iceCubeCount={4} sweetnessGrainBurst={2} />,
    );
    const cubesAfterIncrease = Array.from(
      container.querySelectorAll("[data-ice-cube]"),
    );
    expect(cubesAfterIncrease).toHaveLength(4);
    expect(
      cubesAfterIncrease.map((c) => c.getAttribute("data-dropping")),
    ).toEqual(["false", "false", "true", "true"]);

    // Increasing ice from 4 (Normal) to 6 (Extra) drops ONLY cubes 4 and 5
    rerender(
      <DrinkCup {...baseProps} iceCubeCount={6} sweetnessGrainBurst={2} />,
    );
    const cubesAtSix = Array.from(container.querySelectorAll("[data-ice-cube]"));
    expect(cubesAtSix).toHaveLength(6);
    expect(cubesAtSix.map((c) => c.getAttribute("data-dropping"))).toEqual([
      "false",
      "false",
      "false",
      "false",
      "true",
      "true",
    ]);

    // Decreasing ice from 6 to 0 renders 0 cubes
    rerender(
      <DrinkCup {...baseProps} iceCubeCount={0} sweetnessGrainBurst={2} />,
    );
    expect(container.querySelectorAll("[data-ice-cube]")).toHaveLength(0);
  });

  it("animates only changed ingredient layers and skips all motion under prefers-reduced-motion", () => {
    mockMatchMedia(false);
    const animateSpy = vi.fn();
    (SVGElement.prototype as unknown as { animate: typeof animateSpy }).animate =
      animateSpy;

    const { container, rerender } = render(
      <DrinkCup
        recipeKey="latte"
        temperature="hot"
        cumulativeLevels={[22, 78, 78]}
        middleColor="#ffd898"
        foamColor="#fffdf5"
        iceCubeCount={0}
        sparkling={false}
        sweetnessGrainBurst={0}
        interactive={true}
      />,
    );

    animateSpy.mockClear();

    // Switch to Capuchino [30, 62, 82] -> all 3 levels changed -> 3 animations
    rerender(
      <DrinkCup
        recipeKey="capuchino"
        temperature="hot"
        cumulativeLevels={[30, 62, 82]}
        middleColor="#ffd898"
        foamColor="#fffdf5"
        iceCubeCount={0}
        sparkling={false}
        sweetnessGrainBurst={0}
        interactive={true}
      />,
    );
    expect(animateSpy).toHaveBeenCalledTimes(3);

    animateSpy.mockClear();

    // Change only coffee height [35, 62, 82] -> ONLY 1 layer changed -> 1 animation
    rerender(
      <DrinkCup
        recipeKey="capuchino"
        temperature="hot"
        cumulativeLevels={[35, 62, 82]}
        middleColor="#ffd898"
        foamColor="#fffdf5"
        iceCubeCount={0}
        sparkling={false}
        sweetnessGrainBurst={0}
        interactive={true}
      />,
    );
    expect(animateSpy).toHaveBeenCalledTimes(1);

    // Enable prefers-reduced-motion: reduce -> 0 WAAPI calls and 0 dropping cubes, final level rendered immediately
    mockMatchMedia(true);
    animateSpy.mockClear();

    rerender(
      <DrinkCup
        recipeKey="cold_brew"
        temperature="cold"
        cumulativeLevels={[85, 85, 85]}
        middleColor="#ffd898"
        foamColor="#fffdf5"
        iceCubeCount={4}
        sparkling={false}
        sweetnessGrainBurst={3}
        interactive={true}
      />,
    );

    expect(animateSpy).not.toHaveBeenCalled();
    const coffeeLayer = container.querySelector(
      '[data-cup-layer="coffee"]',
    ) as HTMLElement;
    expect(coffeeLayer.style.transform).toBe(
      `translateY(${computeCupSurfaceY(85)}px)`,
    );
    const cubes = Array.from(container.querySelectorAll("[data-ice-cube]"));
    expect(cubes).toHaveLength(4);
    expect(cubes.every((c) => c.getAttribute("data-dropping") === "false")).toBe(
      true,
    );
    expect(container.querySelectorAll("[data-sugar-grain]")).toHaveLength(0);
  });

  it("reactively updates data-reduced-motion when prefers-reduced-motion media query changes without prop rerender", async () => {
    const media = mockMatchMedia(false);
    const { act } = await import("@testing-library/react");

    const { container } = render(
      <DrinkCup
        recipeKey="cold_brew"
        temperature="cold"
        cumulativeLevels={[85, 85, 85]}
        middleColor="#ffd898"
        foamColor="#fffdf5"
        iceCubeCount={4}
        sparkling={false}
        interactive={true}
      />,
    );

    const stage = container.querySelector('[data-cup-stage="hero"]');
    expect(stage).toHaveAttribute("data-reduced-motion", "false");

    act(() => {
      media.setReducedMotion(true);
    });

    expect(stage).toHaveAttribute("data-reduced-motion", "true");
  });
});

describe("SegmentedRadioGroup and ToggleCheckboxPill", () => {
  it("exposes native radio group and checkbox semantics with keyboard navigation and non-color indicators", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onToggle = vi.fn();

    render(
      <div>
        <SegmentedRadioGroup
          name="dulzor"
          legend="Dulzor"
          value="low"
          onChange={onSelect}
          options={[
            { value: "none", label: "Sin azúcar" },
            { value: "low", label: "Poco" },
            { value: "medium", label: "Medio" },
            { value: "high", label: "Alto" },
          ]}
        />
        <ToggleCheckboxPill
          label="Shot extra"
          checked={false}
          onChange={onToggle}
        />
      </div>,
    );

    expect(screen.getByRole("group", { name: "Dulzor" })).toBeInTheDocument();
    const lowRadio = screen.getByRole("radio", { name: "Poco" });
    expect(lowRadio).toBeChecked();

    // Arrow key navigation triggers selection on native radio group
    lowRadio.focus();
    await user.keyboard("{ArrowRight}");
    expect(onSelect).toHaveBeenCalledWith("medium");

    const shotCheckbox = screen.getByRole("checkbox", { name: "Shot extra" });
    expect(shotCheckbox).not.toBeChecked();
    shotCheckbox.focus();
    await user.keyboard(" ");
    expect(onToggle).toHaveBeenCalledWith(true);
  });
});
