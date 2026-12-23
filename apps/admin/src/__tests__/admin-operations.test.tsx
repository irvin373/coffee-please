import {
  DRINK_KEYS,
  deriveOrderProgress,
  getDefaultCustomization,
} from "@coffee-please/domain";
import type { HostOrderView } from "@coffee-please/server";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminShell } from "../components/admin-shell";

const shellProps = {
  serviceStatus: "closed",
  drinkCount: 12,
  timezone: "America/La_Paz",
  serverConfigured: true,
} as const;

const orderId = "c596d32a-31cf-4b02-9fc7-5ba24d105d96";
const itemIds = [
  "c596d32a-31cf-4b02-9fc7-5ba24d105d97",
  "c596d32a-31cf-4b02-9fc7-5ba24d105d98",
] as const;
const operationUrl = "/api/admin/operations";
const request = vi.fn<typeof fetch>();

function makeOrder(firstStatus: HostOrderView["items"][number]["status"]) {
  const items = (["latte", "espresso"] as const).map((recipeKey, index) => ({
    id: itemIds[index]!,
    orderId,
    position: index + 1,
    recipeKey,
    customization: {
      ...getDefaultCustomization(recipeKey),
      extraShot: index === 0,
    },
    status: index === 0 ? firstStatus : ("received" as const),
    startedAt: null,
    readyAt: null,
    cancelledAt: null,
  }));
  return {
    id: orderId,
    pickupName: "Ana",
    createdAt: "2026-12-21T12:00:00.000Z",
    revision: 1,
    items,
    progress: deriveOrderProgress(items.map((item) => item.status)),
  } satisfies HostOrderView;
}

function snapshot({
  acceptingOrders = false,
  latteAvailable = true,
  orders = [],
}: {
  acceptingOrders?: boolean;
  latteAvailable?: boolean;
  orders?: HostOrderView[];
} = {}) {
  return Response.json({
    ok: true,
    service: { acceptingOrders, revision: 1 },
    drinks: DRINK_KEYS.map((recipeKey) => ({
      recipeKey,
      available: recipeKey !== "latte" || latteAvailable,
    })),
    orders,
  });
}

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function expectAction(call: number, body: object) {
  expect(request).toHaveBeenNthCalledWith(
    call,
    operationUrl,
    expect.objectContaining({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  request.mockReset();
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("host operations dashboard", () => {
  it("does not fetch with an unconfigured server", () => {
    render(<AdminShell {...shellProps} serverConfigured={false} />);
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });

  it("shows a same-origin Google form for both session and callback denial", async () => {
    request.mockResolvedValueOnce(
      Response.json({ ok: false, code: "HOST_UNAUTHORIZED" }, { status: 401 }),
    );
    const { rerender } = render(<AdminShell {...shellProps} />);
    expect(screen.getByText(/Cargando los datos del servicio/)).toBeInTheDocument();
    const login = await screen.findByRole("button", {
      name: "Iniciar sesión con Google",
    });
    expect(login.closest("form")).toHaveAttribute("action", "/auth/login");
    expect(login.closest("form")).toHaveAttribute("method", "post");
    expect(screen.queryByRole("button", { name: "Abrir servicio" })).not.toBeInTheDocument();

    rerender(<AdminShell {...shellProps} authDenied />);
    expect(screen.getByText(/No se pudo autorizar el acceso/)).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("opens and closes service and toggles one of the 12 fixed recipes using confirmed reads", async () => {
    let confirmOpen!: (response: Response) => void;
    request
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockImplementationOnce(() => new Promise((resolve) => { confirmOpen = resolve; }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(snapshot({ acceptingOrders: true, latteAvailable: false }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(snapshot({ latteAvailable: false }));
    render(<AdminShell {...shellProps} />);

    await screen.findByRole("button", { name: "Abrir servicio" });
    const logout = screen.getByRole("button", { name: "Cerrar sesión" });
    expect(logout.closest("form")).toHaveAttribute("action", "/auth/logout");
    expect(logout.closest("form")).toHaveAttribute("method", "post");
    expect(screen.getAllByRole("button", { name: /Disponibilidad de/ })).toHaveLength(13);
    expect(screen.getByText("No hay bebidas en la cola.")).toBeInTheDocument();

    click("Abrir servicio");
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expectAction(2, { action: "set-service", acceptingOrders: true });
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
    click("Actualizar panel");
    click("Disponibilidad de Latte");
    expect(request).toHaveBeenCalledTimes(3);

    confirmOpen(snapshot({ acceptingOrders: true }));
    await screen.findByText("Servicio abierto");
    const latte = screen.getByRole("button", { name: "Disponibilidad de Latte" });
    expect(latte).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(latte);
    await waitFor(() => expect(latte).toHaveAttribute("aria-pressed", "false"));
    expectAction(4, { action: "set-drink", recipeKey: "latte", available: false });
    click("Cerrar servicio");
    await screen.findByRole("button", { name: "Abrir servicio" });
    expectAction(6, { action: "set-service", acceptingOrders: false });
    expect(request).toHaveBeenCalledTimes(7);
  });

  it("allows a single drink to advance while another waits, even with service closed", async () => {
    request
      .mockResolvedValueOnce(snapshot({ orders: [makeOrder("received")] }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(snapshot({ orders: [makeOrder("preparing")] }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(snapshot({ orders: [makeOrder("ready")] }));
    render(<AdminShell {...shellProps} />);

    const prepare = await screen.findByRole("button", { name: /^Preparar Latte/ });
    expect(screen.getByText(/Shot extra/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Marcar listo/ })).not.toBeInTheDocument();
    prepare.focus();
    fireEvent.click(prepare);
    expect(await screen.findByRole("button", { name: /^Marcar listo Latte/ })).toHaveFocus();
    expectAction(2, {
      action: "transition-item",
      orderId,
      itemId: itemIds[0],
      expectedFromStatus: "received",
      toStatus: "preparing",
    });
    expect(screen.getByRole("button", { name: /^Preparar Espresso/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /^Cancelar bebida Latte/ })).toBeEnabled();

    click(/^Marcar listo Latte/);
    await screen.findByText("Listo");
    expectAction(4, {
      action: "transition-item",
      orderId,
      itemId: itemIds[0],
      expectedFromStatus: "preparing",
      toStatus: "ready",
    });
    expect(screen.queryByRole("button", { name: /^(Preparar|Marcar listo|Cancelar bebida) Latte/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Preparar Espresso/ })).toBeEnabled();
  });

  it("reloads after conflict, announces stale state and never retries the transition", async () => {
    request
      .mockResolvedValueOnce(snapshot({ orders: [makeOrder("received")] }))
      .mockResolvedValueOnce(Response.json(
        { ok: false, code: "STATE_TRANSITION_CONFLICT" },
        { status: 409 },
      ))
      .mockResolvedValueOnce(snapshot({ orders: [makeOrder("cancelled")] }));
    render(<AdminShell {...shellProps} />);
    await screen.findByRole("button", { name: /^Preparar Latte/ });
    click(/^Preparar Latte/);
    await screen.findByText("Cancelado");
    expect(screen.getByRole("alert")).toHaveTextContent("El estado de la bebida cambió");
    expect(screen.queryByRole("button", { name: /^Preparar Latte/ })).not.toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenNthCalledWith(3, operationUrl, expect.objectContaining({ method: "GET" }));
  });

  it("preserves confirmed state after a failed write and clears it on denied refresh", async () => {
    request
      .mockResolvedValueOnce(snapshot({ orders: [makeOrder("received")] }))
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockResolvedValueOnce(
        Response.json({ ok: false, code: "HOST_UNAUTHORIZED" }, { status: 401 }),
      );
    render(<AdminShell {...shellProps} />);
    await screen.findByRole("button", { name: /^Preparar Latte/ });
    click("Abrir servicio");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No se pudo guardar"));
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Ana/ })).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(2);

    click("Actualizar panel");
    await screen.findByRole("button", { name: "Iniciar sesión con Google" });
    expect(screen.queryByRole("heading", { name: /Ana/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cerrar sesión" })).not.toBeInTheDocument();
    expect(request).toHaveBeenNthCalledWith(3, operationUrl, expect.objectContaining({ method: "GET" }));
  });
});

it("keeps the confirmed state and blocks another write when the post-write refresh fails", async () => {
  request.mockResolvedValueOnce(snapshot({ orders: [makeOrder("received")] }));
  render(<AdminShell {...shellProps} />);
  await screen.findByRole("button", { name: "Abrir servicio" });

  request.mockResolvedValueOnce(Response.json({ ok: true }));
  request.mockRejectedValueOnce(new Error("Offline"));
  click("Abrir servicio");
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "Abrir servicio" })).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByText("Servicio cerrado", { exact: true })).toBeVisible();

  click("Abrir servicio");
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValueOnce(snapshot({ acceptingOrders: true, orders: [makeOrder("received")] }));
  click("Actualizar panel");
  await screen.findByRole("button", { name: "Cerrar servicio" });
  expect(request).toHaveBeenCalledTimes(4);
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});
