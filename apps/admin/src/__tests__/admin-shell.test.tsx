import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AdminShell } from "../components/admin-shell.js";

afterEach(() => {
  cleanup();
});

describe("AdminShell", () => {
  it("renders compact Spanish host shell with landmarks, status, and host timezone", () => {
    render(
      <AdminShell
        serviceStatus="closed"
        drinkCount={12}
        timezone="America/La_Paz"
        serverConfigured={false}
      />,
    );

    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Panel de servicio" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
    expect(screen.getByText(/America\/La_Paz/)).toBeInTheDocument();
    expect(screen.getByText(/12 bebidas/)).toBeInTheDocument();
  });

  it("shows open status and ready server boundary when configured", () => {
    render(
      <AdminShell
        serviceStatus="open"
        drinkCount={12}
        timezone="America/La_Paz"
        serverConfigured={true}
      />,
    );
    expect(screen.getByText("Servicio abierto")).toBeInTheDocument();
    expect(screen.getByText(/Entorno del servidor listo/)).toBeInTheDocument();
  });
});
