import { DRINK_KEYS, deriveOrderProgress, getDefaultCustomization } from "@coffee-please/domain";
import type { HostOrderView } from "@coffee-please/server";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminShell } from "../components/admin-shell";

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

const shellProps = {
  serviceStatus: "closed",
  drinkCount: 12,
  timezone: "America/La_Paz",
  serverConfigured: true,
} as const;

function makeOrder(id: string, pickupName: string, revision = 1): HostOrderView {
  return {
    id,
    pickupName,
    createdAt: "2026-12-21T18:00:00.000Z",
    revision,
    progress: deriveOrderProgress(["received"]),
    items: [{
      id: `${id.slice(0, 35)}a`,
      orderId: id,
      position: 0,
      recipeKey: "latte",
      customization: getDefaultCustomization("latte"),
      status: "received",
      startedAt: null,
      readyAt: null,
      cancelledAt: null,
    }],
  };
}

function makeSnapshot(serviceRevision: number, orders: HostOrderView[], acceptingOrders = false) {
  return Response.json({
    ok: true,
    service: { acceptingOrders, revision: serviceRevision },
    drinks: DRINK_KEYS.map((recipeKey) => ({ recipeKey, available: true })),
    orders,
  });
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

describe("Admin live operations integration", () => {
  it("subscribes to coffee:host, suppresses historical orders on first load, alerts once per new order, ignores stale revisions, and preserves manual refresh", async () => {
    subMock.cue.mockReturnValue(false);
    const o1 = makeOrder("88888888-8888-4888-8888-888888888801", "Primera");
    const o2 = makeOrder("88888888-8888-4888-8888-888888888802", "Segunda");

    fetchMock
      .mockResolvedValueOnce(makeSnapshot(2, [o1], true))
      // New order arrives
      .mockResolvedValueOnce(makeSnapshot(2, [o1, o2], true))
      // Reconnect replay of same orders must not re-alert
      .mockResolvedValueOnce(makeSnapshot(2, [o1, o2], true))
      // Older service revision must not regress service open state
      .mockResolvedValueOnce(makeSnapshot(1, [o1], false));

    render(<AdminShell {...shellProps} realtimeConfig={realtimeConfig} />);
    expect(subMock.calls).toHaveLength(1);
    const sub = subMock.calls[0]!;
    expect(sub.topic).toBe("coffee:host");
    expect(sub.credentialUrl).toBe("/api/admin/realtime");
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Initial load triggered via subscription join (no duplicate historical alert)
    await act(async () => {
      sub.onReconcile();
    });
    await screen.findByText("Pedido de Primera");
    expect(screen.queryByTestId("host-new-order-alert")).not.toBeInTheDocument();
    expect(subMock.cue).not.toHaveBeenCalled();

    // Signal brings in order 2 -> alerts once visually even when audio fails
    await act(async () => {
      sub.onReconcile();
    });
    const alert = await screen.findByTestId("host-new-order-alert");
    expect(alert).toHaveAttribute("role", "status");
    expect(subMock.cue).toHaveBeenCalledTimes(1);
    expect(subMock.cue).toHaveBeenCalledWith("new-order");

    // Duplicate reconnect signal does not alert again
    await act(async () => {
      sub.onReconcile();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(subMock.cue).toHaveBeenCalledTimes(1);

    // Older service revision does not overwrite newer service state
    await act(async () => {
      sub.onReconcile();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(screen.getByText("Servicio abierto")).toBeInTheDocument();

    // Outage status keeps manual refresh enabled
    await act(async () => {
      sub.onStatusChange?.("stale");
    });
    expect(screen.getByTestId("host-live-status")).toHaveTextContent(/reconectando|sin conexión/i);
    expect(screen.getByRole("button", { name: "Actualizar panel" })).toBeEnabled();
  });

  it("queues one follow-up read for signals received during an in-flight write and stops subscription on 401 sign-out", async () => {
    const o1 = makeOrder("88888888-8888-4888-8888-888888888801", "Primera");
    const postWrite = Promise.withResolvers<Response>();
    fetchMock
      .mockResolvedValueOnce(makeSnapshot(1, [o1], false))
      .mockReturnValueOnce(postWrite.promise)
      .mockResolvedValueOnce(makeSnapshot(2, [o1], true))
      .mockResolvedValueOnce(makeSnapshot(2, [o1, makeOrder("88888888-8888-4888-8888-888888888803", "Tercera")], true))
      .mockResolvedValueOnce(Response.json({ ok: false, code: "HOST_UNAUTHORIZED" }, { status: 401 }));

    render(<AdminShell {...shellProps} realtimeConfig={realtimeConfig} />);
    const sub = subMock.calls[0]!;
    expect(fetchMock).toHaveBeenCalledTimes(0);
    await act(async () => {
      sub.onReconcile();
    });
    await screen.findByRole("button", { name: "Abrir servicio" });

    fireEvent.click(screen.getByRole("button", { name: "Abrir servicio" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // Burst during pending POST queues exactly one follow-up GET after write completes
    await act(async () => {
      sub.onReconcile();
      sub.onReconcile();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      postWrite.resolve(Response.json({ ok: true }));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(await screen.findByText("Pedido de Tercera")).toBeInTheDocument();

    // 401 clears session and stops Realtime subscription
    await act(async () => {
      sub.onReconcile();
    });
    await screen.findByRole("button", { name: "Iniciar sesión con Google" });
    expect(sub.stop).toHaveBeenCalledTimes(1);
  });
});
