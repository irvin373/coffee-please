import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { GuestShell } from "../components/guest-shell.js";

afterEach(() => {
  cleanup();
});

describe("GuestShell E2 interactive menu and local cart", () => {
  it("supports selecting all 12 recipes via temperature switch, named buttons, arrows, and horizontal swipe", () => {
    render(<GuestShell serviceStatus="open" />);

    // Starts on Hot -> Latte
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Latte");
    expect(screen.getByText("Con leche sin lactosa")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Shot extra" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Hielo" })).not.toBeInTheDocument();

    // Named button selection on Hot
    fireEvent.click(screen.getByRole("button", { name: "Capuchino" }));
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Capuchino");
    expect(screen.getByText("Café 30%")).toBeInTheDocument();
    expect(screen.getByText("Leche 32%")).toBeInTheDocument();
    expect(screen.getByText("Espuma 20%")).toBeInTheDocument();

    // Arrow selection wraps across the 5 hot drinks
    fireEvent.click(screen.getByRole("button", { name: "Bebida siguiente" }));
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Flat White");
    fireEvent.click(screen.getByRole("button", { name: "Bebida siguiente" }));
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Latte");
    fireEvent.click(screen.getByRole("button", { name: "Bebida anterior" }));
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Flat White");

    // Switch to Cold (Frío) -> Cold Brew, shows Hielo instead of Shot extra
    fireEvent.click(screen.getByRole("radio", { name: "Frío" }));
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Cold Brew");
    expect(screen.getByRole("group", { name: "Hielo" })).toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: "Shot extra" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Con leche sin lactosa"),
    ).not.toBeInTheDocument();

    // Horizontal swipe left advances to Dalgona; swipe right returns to Cold Brew
    const stage = screen.getByTestId("cup-swipe-stage");
    fireEvent.touchStart(stage, {
      touches: [{ clientX: 220, clientY: 120 }],
    });
    fireEvent.touchEnd(stage, {
      changedTouches: [{ clientX: 110, clientY: 124 }],
    });
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Dalgona");
    expect(screen.getByText("Espuma de café 25%")).toBeInTheDocument();
    expect(screen.getByText("Con leche sin lactosa")).toBeInTheDocument();

    fireEvent.touchStart(stage, {
      touches: [{ clientX: 90, clientY: 120 }],
    });
    fireEvent.touchEnd(stage, {
      changedTouches: [{ clientX: 210, clientY: 118 }],
    });
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent("Cold Brew");

    // Verify Cold Brew variations are selectable by button
    fireEvent.click(
      screen.getByRole("button", { name: "Cold Brew con agua con gas" }),
    );
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent(
      "Cold Brew con agua con gas",
    );
    expect(screen.getByText("Agua con gas 30%")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Cold Brew con soda de pomelo" }),
    );
    expect(screen.getByText("Soda de pomelo 30%")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Cold Brew con jugo de naranja" }),
    );
    expect(screen.getByText("Jugo de naranja 10%")).toBeInTheDocument();
  });

  it("adds Viennese coffee with the selected ice cream to the cart", () => {
    render(<GuestShell serviceStatus="open" />);
    fireEvent.click(screen.getByRole("radio", { name: "Frío" }));
    fireEvent.click(screen.getByRole("button", { name: "Café vienés frío" }));
    expect(screen.getByText("Helado 40%")).toBeInTheDocument();
    expect(document.querySelectorAll("[data-ice-cube]")).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "Hielo" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("ice-cream-scoop")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Chocolate" }));
    expect(screen.getByTestId("ice-cream-scoop")).toHaveAttribute("data-flavor", "chocolate");
    expect(screen.getByTestId("ice-cream-scoop")).toHaveAttribute("transform", "translate(0 70)");
    fireEvent.click(screen.getByRole("radio", { name: "Vainilla" }));
    expect(screen.getByTestId("ice-cream-scoop")).toHaveAttribute("data-flavor", "vanilla");
    fireEvent.click(screen.getByRole("radio", { name: "Chocolate" }));
    fireEvent.click(screen.getByRole("button", { name: "Agregar al pedido" }));
    expect(screen.getByText(/Helado de chocolate/)).toBeInTheDocument();
    expect(screen.getByTestId("ice-cream-scoop")).toHaveAttribute("data-flavor", "chocolate");
    expect(screen.getByTestId("ice-cream-scoop")).toHaveAttribute("transform", "translate(0 70)");
    expect(document.querySelectorAll("[data-ice-cube]")).toHaveLength(0);
  });

  it("edits two copies of the same drink independently in the local cart without mutating sibling items", () => {
    render(<GuestShell serviceStatus="open" />);

    // Add copy 1 of Latte with default options (Poco azúcar, no extra shot)
    fireEvent.click(screen.getByRole("button", { name: "Agregar al pedido" }));

    expect(
      screen.getByRole("heading", { level: 1, name: "Tu pedido" }),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId(/^cart-item-/)).toHaveLength(1);

    // Return to menu and add copy 2 of Latte with identical initial defaults
    fireEvent.click(screen.getByRole("button", { name: "Agregar otra bebida" }));
    fireEvent.click(screen.getByRole("button", { name: "Agregar al pedido" }));

    const itemsBeforeEdit = screen.getAllByTestId(/^cart-item-/);
    expect(itemsBeforeEdit).toHaveLength(2);
    expect(itemsBeforeEdit[0]).toHaveTextContent(
      "Poco azúcar · Leche sin lactosa",
    );
    expect(itemsBeforeEdit[1]).toHaveTextContent(
      "Poco azúcar · Leche sin lactosa",
    );

    // Edit copy 2: Alto azúcar + Shot extra
    fireEvent.click(
      screen.getByRole("button", { name: "Editar Latte (bebida 2)" }),
    );
    expect(
      screen.getByRole("heading", { level: 1, name: "Editar bebida" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Alto" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Shot extra" }));
    fireEvent.click(screen.getByRole("button", { name: "Guardar cambios" }));

    const itemsAfterSecondEdit = screen.getAllByTestId(/^cart-item-/);
    expect(itemsAfterSecondEdit).toHaveLength(2);
    // Copy 1 remains completely untouched
    expect(within(itemsAfterSecondEdit[0]!).getByText(/Poco azúcar/)).toBeInTheDocument();
    expect(itemsAfterSecondEdit[0]).not.toHaveTextContent("Shot extra");
    // Copy 2 reflects the saved customizations
    expect(itemsAfterSecondEdit[1]).toHaveTextContent(
      "Alto azúcar · Shot extra · Leche sin lactosa",
    );

    // Start editing copy 1, make an unsaved tweak, then cancel via "Volver al pedido"
    fireEvent.click(
      screen.getByRole("button", { name: "Editar Latte (bebida 1)" }),
    );
    fireEvent.click(screen.getByRole("radio", { name: "Sin azúcar" }));
    fireEvent.click(screen.getByRole("button", { name: "Volver al pedido" }));

    const itemsAfterCancel = screen.getAllByTestId(/^cart-item-/);
    expect(itemsAfterCancel[0]).toHaveTextContent(
      "Poco azúcar · Leche sin lactosa",
    );
    expect(itemsAfterCancel[1]).toHaveTextContent(
      "Alto azúcar · Shot extra · Leche sin lactosa",
    );

    // Remove copy 1 and verify copy 2 stays intact
    fireEvent.click(
      screen.getByRole("button", { name: "Quitar Latte (bebida 1)" }),
    );
    const remaining = screen.getAllByTestId(/^cart-item-/);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toHaveTextContent(
      "Alto azúcar · Shot extra · Leche sin lactosa",
    );
  });

  it("keeps menu browsable when service is closed or a drink is unavailable while blocking additions", () => {
    render(
      <GuestShell
        serviceStatus="closed"
        availability={{ espresso: false }}
      />,
    );

    expect(
      screen.getByText("Pedidos cerrados · Puedes explorar el menú."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Agregar al pedido" }),
    ).toBeDisabled();

    // Still browsable while closed; unavailable drink explicitly shows No disponible
    fireEvent.click(screen.getByRole("button", { name: /Espresso/ }));
    expect(screen.getByTestId("selected-drink-title")).toHaveTextContent(
      "Espresso",
    );
    const primaryCta = screen.getByRole("button", { name: "No disponible" });
    expect(primaryCta).toBeDisabled();
  });
});
