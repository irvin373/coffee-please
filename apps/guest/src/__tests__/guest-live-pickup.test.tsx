import { deriveOrderProgress, getDefaultCustomization, type OrderItemStatus } from "@coffee-please/domain";
import type { GuestOrderView } from "@coffee-please/server";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestShell } from "../components/guest-shell";
import { GuestTracking } from "../components/guest-tracking";

interface SubscriptionCall {
  topic: string;
  credentialUrl: string;
  onReconcile: () => void;
  onStatusChange?: (status: "connecting" | "connected" | "stale" | "denied") => void;
  onCredentialDenied?: () => void;
  stop: ReturnType<typeof vi.fn>;
}

const subMock = vi.hoisted(() => ({
  calls: [] as SubscriptionCall[],
  cue: vi.fn(),
}));

vi.mock("@coffee-please/ui", async () => {
  const actual = await vi.importActual<typeof import("@coffee-please/ui")>("@coffee-please/ui");
  return {
    ...actual,
    playForegroundCue: subMock.cue,
    subscribeRealtimeTopic: vi.fn((options: Omit<SubscriptionCall, "stop">) => {
      const entry: SubscriptionCall = { ...options, stop: vi.fn() };
      subMock.calls.push(entry);
      return { stop: entry.stop };
    }),
  };
});

const realtimeConfig = {
  supabaseUrl: "http://127.0.0.1:54321",
  supabasePublishableKey: "sb_publishable_test",
};

const orderId = "77777777-7777-4777-8777-777777777771";
const item1 = "77777777-7777-4777-8777-777777777772";
const item2 = "77777777-7777-4777-8777-777777777773";

function makeOrder(
  revision: number,
  status1: OrderItemStatus,
  status2: OrderItemStatus = "preparing",
): GuestOrderView {
  return {
    id: orderId,
    createdAt: "2026-12-21T18:00:00.000Z",
    expiresAt: "2026-12-22T18:00:00.000Z",
    revision,
    pickupName: "Camila",
    progress: deriveOrderProgress([status1, status2]),
    items: [
      {
        id: item1,
        orderId,
        position: 0,
        recipeKey: "latte",
        customization: getDefaultCustomization("latte"),
        status: status1,
        startedAt: null,
        readyAt: status1 === "ready" ? "2026-12-21T18:02:00.000Z" : null,
        cancelledAt: null,
      },
      {
        id: item2,
        orderId,
        position: 1,
        recipeKey: "cold_brew",
        customization: getDefaultCustomization("cold_brew"),
        status: status2,
        startedAt: "2026-12-21T18:01:00.000Z",
        readyAt: status2 === "ready" ? "2026-12-21T18:03:00.000Z" : null,
        cancelledAt: null,
      },
    ],
  };
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  subMock.calls.length = 0;
  subMock.cue.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Guest live pickup integration", () => {
  it("subscribes to coffee:menu only when realtimeConfig is provided and reconciles availability without regressing older revisions", async () => {
    render(<GuestShell serviceStatus="open" drinkCount={12} availability={{ espresso: true }} />);
    expect(subMock.calls).toHaveLength(0);
    cleanup();

    fetchMock
      .mockResolvedValueOnce(Response.json({
        ok: true,
        acceptingOrders: false,
        serviceRevision: 3,
        drinks: [{ recipeKey: "latte", available: true }, { recipeKey: "espresso", available: false }],
      }))
      // Older revision must be ignored
      .mockResolvedValueOnce(Response.json({
        ok: true,
        acceptingOrders: true,
        serviceRevision: 2,
        drinks: [{ recipeKey: "latte", available: true }, { recipeKey: "espresso", available: true }],
      }))
      // Equal revision drink toggle must be applied
      .mockResolvedValueOnce(Response.json({
        ok: true,
        acceptingOrders: false,
        serviceRevision: 3,
        drinks: [{ recipeKey: "latte", available: true }, { recipeKey: "espresso", available: true }],
      }));

    render(
      <GuestShell
        serviceStatus="open"
        serviceRevision={2}
        drinkCount={12}
        availability={{ latte: true, espresso: true }}
        realtimeConfig={realtimeConfig}
      />,
    );

    expect(subMock.calls).toHaveLength(1);
    expect(subMock.calls[0]?.topic).toBe("coffee:menu");
    expect(subMock.calls[0]?.credentialUrl).toBe("/api/guest/realtime/menu");

    await act(async () => {
      subMock.calls[0]!.onReconcile();
    });
    await screen.findByText("Servicio cerrado");
    fireEvent.click(screen.getByRole("button", { name: /^Espresso/ }));
    expect(screen.getByRole("button", { name: /^No disponible$/ })).toBeDisabled();

    // Older revision ignored
    await act(async () => {
      subMock.calls[0]!.onReconcile();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Servicio cerrado")).toBeInTheDocument();

    // Equal revision drink toggle applied
    await act(async () => {
      subMock.calls[0]!.onReconcile();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("button", { name: /^Agregar al pedido$/ })).toBeDisabled();
    expect(screen.queryByText("No disponible")).not.toBeInTheDocument();
  });

  it("subscribes before fetching, coalesces mid-fetch bursts, ignores older revisions, and alerts once per ready drink even when audio fails", async () => {
    subMock.cue.mockReturnValue(false);
    const firstFetch = Promise.withResolvers<Response>();
    fetchMock
      .mockReturnValueOnce(firstFetch.promise)
      .mockResolvedValueOnce(Response.json({ ok: true, order: makeOrder(2, "ready", "preparing") }))
      // Older revision ignored
      .mockResolvedValueOnce(Response.json({ ok: true, order: makeOrder(1, "received", "received") }))
      // Reconnect equal revision must not re-alert
      .mockResolvedValueOnce(Response.json({ ok: true, order: makeOrder(2, "ready", "preparing") }));

    render(
      <GuestTracking
        orderId={orderId}
        initialOrder={makeOrder(1, "received", "preparing")}
        realtimeConfig={realtimeConfig}
      />,
    );

    expect(subMock.calls).toHaveLength(1);
    const sub = subMock.calls[0]!;
    expect(sub.topic).toBe(`coffee:order:${orderId}`);
    expect(sub.credentialUrl).toBe(`/api/guest/orders/${orderId}/realtime`);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Join triggers first fetch; burst during pending fetch coalesces into one follow-up fetch
    await act(async () => {
      sub.onReconcile();
      await Promise.resolve();
      sub.onReconcile();
      sub.onReconcile();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstFetch.resolve(Response.json({ ok: true, order: makeOrder(1, "preparing", "preparing") }));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const readyAlert = await screen.findByTestId("guest-ready-alert");
    expect(readyAlert).toHaveAttribute("role", "status");
    expect(readyAlert).toHaveTextContent("Latte");
    expect(subMock.cue).toHaveBeenCalledTimes(1);
    expect(subMock.cue).toHaveBeenCalledWith("ready");

    // Older revision and reconnect equal revision do not regress UI or duplicate alert
    await act(async () => {
      sub.onReconcile();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(screen.getByText("Listo")).toBeInTheDocument();

    await act(async () => {
      sub.onReconcile();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(subMock.cue).toHaveBeenCalledTimes(1);
  });

  it("emits zero historical alerts on fresh reload and keeps manual refresh visible on stale or denied channel", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, order: makeOrder(2, "ready", "preparing") }));

    render(<GuestTracking orderId={orderId} realtimeConfig={realtimeConfig} />);
    const sub = subMock.calls[0]!;

    await act(async () => {
      sub.onStatusChange?.("stale");
      sub.onReconcile();
    });
    await screen.findByText("Listo");
    expect(screen.queryByTestId("guest-ready-alert")).not.toBeInTheDocument();
    expect(subMock.cue).not.toHaveBeenCalled();
    expect(screen.getByTestId("guest-live-status")).toHaveTextContent(/reconectando|sin conexión/i);
    expect(screen.getByRole("button", { name: "Actualizar estado" })).toBeEnabled();

    // Denied credential clears order details if snapshot returns 404
    fetchMock.mockResolvedValueOnce(Response.json({ ok: false, code: "GUEST_ACCESS_DENIED" }, { status: 404 }));
    await act(async () => {
      sub.onCredentialDenied?.();
      sub.onReconcile();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("No podemos mostrar este pedido");
    expect(screen.queryByText("Camila")).not.toBeInTheDocument();
  });
});
