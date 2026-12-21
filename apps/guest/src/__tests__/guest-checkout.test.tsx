import {
  deriveOrderProgress,
  getDefaultCustomization,
  type OrderItemStatus,
} from "@coffee-please/domain";
import type { GuestOrderView } from "@coffee-please/server";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestShell } from "../components/guest-shell.js";
import { useGuestCheckout } from "../components/guest-checkout.js";

const attemptId = "150d137d-ab90-4095-88fc-cc412b2fa9d0";
const orderId = "1c39a673-0492-4fb4-b62f-f8a7d18806a3";
const itemId = "c47cfa16-aac2-4615-b237-2000234d1645";
const checkout = `/api/guest/checkout/${attemptId}`;
const tracking = `/api/guest/orders/${orderId}`;
const defaultCustomization = getDefaultCustomization("latte");
const request = (body: unknown) => expect.objectContaining({
  method: "POST",
  credentials: "same-origin",
  redirect: "error",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const success = { ok: true };
const fetchMock = vi.fn<typeof fetch>();

function guestOrder(status: OrderItemStatus, revision = 1): GuestOrderView {
  return {
    id: orderId,
    createdAt: "2026-06-01T12:00:00.000Z",
    expiresAt: "2026-06-02T12:00:00.000Z",
    revision,
    pickupName: "Ana",
    progress: deriveOrderProgress([status, "preparing"]),
    items: [
      {
        id: itemId,
        orderId,
        position: 1,
        recipeKey: "latte",
        customization: defaultCustomization,
        status,
        startedAt: null,
        readyAt: null,
        cancelledAt: status === "cancelled" ? "2026-06-01T12:02:00.000Z" : null,
      },
      {
        id: "9e7147fb-faf2-49ad-81e8-dcaa3d6c6497",
        orderId,
        position: 2,
        recipeKey: "capuchino",
        customization: getDefaultCustomization("capuchino"),
        status: "preparing",
        startedAt: "2026-06-01T12:01:00.000Z",
        readyAt: null,
        cancelledAt: null,
      },
    ],
  };
}

function respond(data: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce(Response.json(data, { status }));
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function addLatte(name = "Ana") {
  click("Agregar al pedido");
  fireEvent.change(screen.getByRole("textbox", { name: /Nombre para retirar/ }), {
    target: { value: name },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(crypto, "randomUUID").mockReturnValue(attemptId);
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Guest checkout and private tracking", () => {
  it("sends only the pickup name and chosen drinks, then tracks just by order reference", async () => {
    render(<GuestShell />);
    addLatte("  Ana  ");
    respond(success);
    respond({ ...success, order: guestOrder("received") });
    click("Confirmar pedido");

    await screen.findByRole("heading", { name: "Estado de tu pedido" });
    expect(fetchMock.mock.calls).toEqual([
      [`${checkout}/prepare`, request({})],
      [checkout, request({
        pickupName: "Ana",
        items: [{ recipeKey: "latte", customization: defaultCustomization }],
      })],
    ]);
    expect(window.location.search).toBe(`?pedido=${orderId}`);
    expect(screen.getByText("Recibido")).toBeInTheDocument();
    expect(screen.getByText("En preparación")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Cancelar / })).toHaveLength(1);

    respond({ ...success, order: guestOrder("cancelled", 2) });
    click("Cancelar Latte (bebida 1)");
    await screen.findByText("Cancelado");
    expect(fetchMock).toHaveBeenLastCalledWith(
      `${tracking}/items/${itemId}/cancel`,
      request({}),
    );
    expect(screen.queryByRole("button", { name: /^Cancelar / })).not.toBeInTheDocument();
  });

  it("restores tracking after a reload, refreshes only on request, and removes order details on denial", async () => {
    respond({ ...success, order: guestOrder("received") });
    render(<GuestShell initialOrderId={orderId} />);
    await screen.findByText("Recibido");
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      tracking,
      expect.objectContaining({ credentials: "same-origin", cache: "no-store" }),
    );

    respond({ ...success, order: guestOrder("ready", 2) });
    click("Actualizar estado");
    await screen.findByText("Listo");
    expect(screen.queryByRole("button", { name: /^Cancelar / })).not.toBeInTheDocument();

    respond({ ok: false, code: "GUEST_ACCESS_DENIED" }, 404);
    click("Actualizar estado");
    expect(await screen.findByRole("alert")).toHaveTextContent("No podemos mostrar este pedido");
    expect(screen.queryByText("Latte")).not.toBeInTheDocument();
    expect(screen.queryByText(guestOrder("ready").pickupName)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("uses the current server state if cancellation conflicts with started preparation", async () => {
    respond({ ...success, order: guestOrder("received") });
    render(<GuestShell initialOrderId={orderId} />);
    await screen.findByText("Recibido");
    respond({ ok: false, code: "STATE_TRANSITION_CONFLICT", order: guestOrder("preparing", 2) }, 409);
    click("Cancelar Latte (bebida 1)");

    expect(await screen.findByRole("alert")).toHaveTextContent("ya no se puede cancelar");
    expect(screen.getAllByText("En preparación")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /^Cancelar / })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("preserves the cart on service and drink rejection, marks the affected drink, and requires fresh confirmation", async () => {
    render(<GuestShell />);
    addLatte();
    click("Agregar otra bebida");
    click("Capuchino");
    click("Agregar al pedido");

    respond(success);
    respond({ ok: false, code: "SERVICE_CLOSED" }, 409);
    click("Confirmar pedido");
    expect(await screen.findByRole("alert")).toHaveTextContent("El servicio está cerrado");
    expect(screen.getAllByTestId(/^cart-item-/)).toHaveLength(2);

    respond(success);
    respond({ ok: false, code: "DRINKS_UNAVAILABLE", unavailableRecipeKeys: ["latte"] }, 409);
    click("Confirmar pedido");
    expect(await screen.findByRole("alert")).toHaveTextContent("Algunas bebidas ya no están disponibles");
    const [latte, capuchino] = screen.getAllByTestId(/^cart-item-/);
    expect(within(latte!).getByText("No disponible")).toBeInTheDocument();
    expect(within(capuchino!).queryByText("No disponible")).not.toBeInTheDocument();

    click("Quitar Latte (bebida 1)");
    expect(screen.getByRole("textbox", { name: /Nombre para retirar/ })).toHaveValue("Ana");
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const nextAttempt = "60c3f0bd-e73d-4250-9be0-036b77ba65c2";
    vi.mocked(crypto.randomUUID).mockReturnValue(nextAttempt);
    respond(success);
    respond({ ...success, order: guestOrder("received") });
    click("Confirmar pedido");
    await screen.findByRole("heading", { name: "Estado de tu pedido" });
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/guest/checkout/${nextAttempt}`,
      request({ pickupName: "Ana", items: [{ recipeKey: "capuchino", customization: getDefaultCustomization("capuchino") }] }),
    );
  });

  it("does not replay an uncertain submission until explicitly retried with the same path and payload", async () => {
    render(<GuestShell />);
    addLatte();
    respond(success);
    fetchMock.mockRejectedValueOnce(new TypeError("Network error"));
    click("Confirmar pedido");
    const retry = await screen.findByRole("button", { name: "Reintentar envío" });
    expect(screen.getByRole("textbox", { name: /Nombre para retirar/ })).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Editar Latte (bebida 1)" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Quitar Latte (bebida 1)" })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    respond({ ok: false, code: "TEMPORARILY_UNAVAILABLE" }, 503);
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toBeEnabled());
    expect(fetchMock).toHaveBeenCalledTimes(3);

    respond({ ...success, order: guestOrder("received") });
    fireEvent.click(retry);
    await screen.findByRole("heading", { name: "Estado de tu pedido" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]).toEqual(fetchMock.mock.calls[1]);
    expect(fetchMock.mock.calls[3]).toEqual(fetchMock.mock.calls[1]);
    expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
  });

  it("allows only one submission while preparation and submission are pending", async () => {
    const prepare = Promise.withResolvers<Response>();
    const submit = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(prepare.promise).mockReturnValueOnce(submit.promise);
    const onOrder = vi.fn();
    const { result } = renderHook(() => useGuestCheckout(onOrder));
    const cart = [{ id: "1", recipeKey: "latte", customization: defaultCustomization }] as const;

    act(() => {
      void result.current.confirm("Ana", cart);
      void result.current.confirm("Ana", cart);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => prepare.resolve(Response.json(success)));
    act(() => { void result.current.confirm("Ana", cart); });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const order = guestOrder("received");
    await act(async () => submit.resolve(Response.json({ ...success, order })));
    expect(onOrder).toHaveBeenCalledExactlyOnceWith(order);
  });

  it("requires fresh confirmation after a failed prepare and retries an unreadable submit unchanged", async () => {
    render(<GuestShell />);
    addLatte();
    fetchMock.mockRejectedValueOnce(new TypeError("Network error"));
    click("Confirmar pedido");
    expect(await screen.findByRole("alert")).toHaveTextContent("Vuelve a confirmar");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    respond(success);
    fetchMock.mockResolvedValueOnce(new Response("unreadable", { status: 200 }));
    click("Confirmar pedido");
    const retry = await screen.findByRole("button", { name: "Reintentar envío" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    respond({ ...success, order: guestOrder("received") });
    fireEvent.click(retry);
    await screen.findByRole("heading", { name: "Estado de tu pedido" });
    expect(fetchMock.mock.calls[3]).toEqual(fetchMock.mock.calls[2]);
  });

  it("shows Spanish validation only after interaction and keeps unconfigured checkout disabled", () => {
    const rendered = render(<GuestShell />);
    addLatte("   ");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    click("Confirmar pedido");
    expect(screen.getByRole("alert")).toHaveTextContent("Escribe un nombre");
    expect(screen.getByRole("textbox", { name: /Nombre para retirar/ })).toHaveFocus();
    expect(fetchMock).not.toHaveBeenCalled();
    rendered.unmount();

    render(<GuestShell checkoutEnabled={false} />);
    click("Agregar al pedido");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirmar pedido" })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
