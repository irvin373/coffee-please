import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AdminReporting } from "../components/admin-reporting";

const report = {
  fulfilledOrders: 1, servedDrinks: 2, timedDrinks: 2,
  averagePreparationSeconds: 90,
  breakdown: [{ day: "2026-01-01", recipeKey: "latte", sweetness: "none", ice: "none", extraShot: false, servedDrinks: 2, timedDrinks: 2, averagePreparationSeconds: 90 }],
  history: [{ day: "2026-01-01", items: [{ recipeKey: "latte", sweetness: "none", ice: "none", extraShot: false, status: "cancelled" }] }],
};
const initialRange = { from: "2026-01-01", through: "2026-01-05" };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows metrics and anonymous item history, replaces stale data on denial, and only fetches on request", async () => {
  const fetchReport = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, report })))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetchReport);
  render(<AdminReporting initialRange={initialRange} />);

  const totals = (await screen.findByRole("heading", { name: "Resumen del período" })).closest("section")!;
  expect(within(totals).getByText("1 min 30 s")).toBeInTheDocument();
  expect(within(screen.getByRole("heading", { name: "Historial anónimo" }).closest("section")!).getByText(/Cancelado/)).toBeInTheDocument();
  expect(fetchReport).toHaveBeenCalledTimes(1);

  fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: "2026-01-06" } });
  expect(fetchReport).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Consultar informe" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Inicia sesión");
  expect(screen.queryByRole("heading", { name: "Historial anónimo" })).not.toBeInTheDocument();
  expect(fetchReport).toHaveBeenLastCalledWith(
    "/api/admin/reporting?from=2026-01-01&through=2026-01-06",
    expect.objectContaining({ cache: "no-store" }),
  );
});
