import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { GuestShell } from "../components/guest-shell.js";

afterEach(() => {
  cleanup();
});

describe("GuestShell", () => {
  it("renders Spanish mobile-first guest shell with default closed service status", () => {
    render(<GuestShell serviceStatus="closed" drinkCount={12} />);

    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Carta de hoy" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
    expect(screen.getByText(/12 bebidas/)).toBeInTheDocument();
    expect(screen.queryByText(/\$|precio|pagar/i)).not.toBeInTheDocument();
  });

  it("announces open service state with explicit Spanish text", () => {
    render(<GuestShell serviceStatus="open" drinkCount={12} />);
    expect(screen.getByText("Servicio abierto")).toBeInTheDocument();
  });
});
