// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/api/admin/reporting/route";

const mock = vi.hoisted(() => ({ identity: vi.fn(), pool: vi.fn(), reporting: vi.fn() }));
vi.mock("../lib/admin-auth", () => ({ readAdminHost: mock.identity }));
vi.mock("@coffee-please/server", () => ({
  createPgPoolDatabase: mock.pool,
  readHostReporting: mock.reporting,
  readAdminServerConfig: () => ({
    appOrigin: "https://admin.example.test", databaseUrl: "postgresql://synthetic",
    authorizedHostEmail: "host@example.test",
  }),
}));

const session = { role: "authenticated", email: "host@example.test" };
const url = "https://admin.example.test/api/admin/reporting";
const range = "?from=2026-01-01&through=2026-01-31";
const report = {
  fulfilledOrders: 0, servedDrinks: 0, timedDrinks: 0,
  averagePreparationSeconds: null, breakdown: [], history: [],
};
const get = (query = range) => GET(new NextRequest(url + query));

describe("E7 private reporting HTTP", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.identity.mockImplementation((_request, response) => {
      response.cookies.set("test-session", "refreshed", { httpOnly: true });
      return Promise.resolve({ status: "authenticated", session });
    });
    mock.pool.mockReturnValue({ name: "disposable" });
    mock.reporting.mockResolvedValue({ ok: true, report });
  });

  it("returns no-store results and forwards refreshed host cookies", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.cookies.get("test-session")).toMatchObject({ httpOnly: true, value: "refreshed" });
    expect(await response.json()).toEqual({ ok: true, report });
    expect(mock.reporting).toHaveBeenCalledWith(
      { name: "disposable" }, expect.objectContaining({ authorizedHostEmail: session.email }), session,
      { from: "2026-01-01", through: "2026-01-31" },
    );
  });

  it("does not read reports for an unauthorized caller and denies database identity mismatch", async () => {
    mock.identity.mockResolvedValueOnce({ status: "unauthorized" });
    const denied = await get();
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ ok: false, code: "HOST_UNAUTHORIZED" });
    expect(mock.reporting).not.toHaveBeenCalled();
    mock.reporting.mockResolvedValueOnce({ ok: false, code: "HOST_UNAUTHORIZED", message: "Wrong host denied" });
    const mismatch = await get();
    expect(mismatch.status).toBe(401);
    expect(await mismatch.json()).toEqual({ ok: false, code: "HOST_UNAUTHORIZED" });
  });

  it("returns a private, generic failure when identity or reporting is unavailable", async () => {
    mock.identity.mockResolvedValueOnce({ status: "unavailable" });
    const unavailable = await get();
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ ok: false, code: "TEMPORARILY_UNAVAILABLE" });
    expect(mock.reporting).not.toHaveBeenCalled();

    mock.reporting.mockRejectedValueOnce(new Error("Private database diagnostic"));
    const failed = await get();
    expect(failed.status).toBe(503);
    expect(failed.headers.get("cache-control")).toBe("private, no-store");
    expect(failed.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await failed.json()).toEqual({ ok: false, code: "TEMPORARILY_UNAVAILABLE" });
  });

  it("rejects ambiguous parameters and invalid ranges without a report", async () => {
    const duplicate = await get(range + "&from=2026-01-02");
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toEqual({ ok: false, code: "INVALID_REPORT_RANGE" });
    expect(mock.reporting).not.toHaveBeenCalled();
    mock.reporting.mockResolvedValueOnce({ ok: false, code: "INVALID_REPORT_RANGE" });
    const invalid = await get("?from=2026-02-30&through=2026-03-02");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ ok: false, code: "INVALID_REPORT_RANGE" });
  });
});
