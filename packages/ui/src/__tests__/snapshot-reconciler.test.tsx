import { describe, expect, it, vi } from "vitest";
import { createSnapshotReconciler } from "../snapshot-reconciler.js";

describe("event-driven snapshot reconciliation", () => {
  it("stays idle without an explicit request, then combines a burst into one read", async () => {
    const read = vi.fn().mockResolvedValue("snapshot");
    const accept = vi.fn();
    const reconcile = createSnapshotReconciler({ read, accept });
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();

    await Promise.all([reconcile.request(), reconcile.request(), reconcile.request()]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledExactlyOnceWith("snapshot");
    reconcile.stop();
  });

  it("runs one follow-up read for a burst received during a pending snapshot", async () => {
    const first = Promise.withResolvers<number>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(2);
    const accept = vi.fn();
    const reconcile = createSnapshotReconciler({ read, accept });
    const drained = reconcile.request();
    await Promise.resolve();

    void reconcile.request();
    void reconcile.request();
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve(1);
    await drained;

    expect(read).toHaveBeenCalledTimes(2);
    expect(accept.mock.calls).toEqual([[1], [2]]);
    reconcile.stop();
  });

  it("reports failures and waits for a new event instead of retrying on a timer", async () => {
    const failure = new Error("Offline");
    const read = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(9);
    const accept = vi.fn();
    const onError = vi.fn();
    const reconcile = createSnapshotReconciler({ read, accept, onError });

    await reconcile.request();
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(read).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();

    await reconcile.request();
    expect(accept).toHaveBeenCalledExactlyOnceWith(9);
    reconcile.stop();
  });

  it("aborts on stop and discards a late result and queued follow-up", async () => {
    const first = Promise.withResolvers<number>();
    const read = vi.fn((_signal: AbortSignal) => first.promise);
    const accept = vi.fn();
    const onError = vi.fn();
    const reconcile = createSnapshotReconciler({ read, accept, onError });
    const drained = reconcile.request();
    await Promise.resolve();

    void reconcile.request();
    reconcile.stop();
    expect(read.mock.calls[0]?.[0].aborted).toBe(true);
    first.resolve(1);
    await drained;
    await reconcile.request();

    expect(read).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
