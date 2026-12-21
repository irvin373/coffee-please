import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionButton, AppShell, StatusBadge, SurfaceCard } from "../index.js";

afterEach(() => {
  cleanup();
});

describe("@coffee-please/ui primitives", () => {
  it("renders semantic landmarks, skip link, and a single h1 inside AppShell", () => {
    render(
      <AppShell
        brand="Coffee Please"
        subtitle="Carta de invitados"
        title="Menú de hoy"
        status={<StatusBadge label="Servicio cerrado" tone="closed" />}
        footerText="Bebidas gratuitas para invitados."
      >
        <SurfaceCard title="Estado inicial">
          <p>Espacio listo para elegir tu bebida.</p>
        </SurfaceCard>
      </AppShell>,
    );

    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("contentinfo")).toBeInTheDocument();

    const skipLink = screen.getByRole("link", {
      name: "Saltar al contenido principal",
    });
    expect(skipLink).toHaveAttribute("href", "#contenido-principal");

    const heading = screen.getByRole("heading", { level: 1, name: "Menú de hoy" });
    expect(heading).toHaveAttribute("id", "contenido-principal");
    expect(heading).toHaveAttribute("tabindex", "-1");

    expect(
      screen.getByRole("heading", { level: 2, name: "Estado inicial" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
  });

  it("renders StatusBadge with explicit text independent of color and decorative dot hidden", () => {
    const { container } = render(<StatusBadge label="Abierto" tone="open" />);
    expect(screen.getByText("Abierto")).toBeInTheDocument();
    const dot = container.querySelector('[aria-hidden="true"]');
    expect(dot).not.toBeNull();
  });

  it("defaults ActionButton to type=button and supports keyboard activation", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    render(<ActionButton onClick={onClick}>Actualizar estado</ActionButton>);

    const button = screen.getByRole("button", { name: "Actualizar estado" });
    expect(button).toHaveAttribute("type", "button");

    button.focus();
    await user.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("supports Radix Slot composition with asChild", () => {
    render(
      <ActionButton asChild variant="secondary">
        <a href="#estado">Ir al estado</a>
      </ActionButton>,
    );

    const link = screen.getByRole("link", { name: "Ir al estado" });
    expect(link).toHaveAttribute("href", "#estado");
  });
});
