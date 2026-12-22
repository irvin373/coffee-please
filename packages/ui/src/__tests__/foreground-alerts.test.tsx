import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createNewOrderAlertTracker,
  createReadyDrinkAlertTracker,
  playForegroundCue,
} from "../foreground-alerts.js";

describe("foreground alert deduplication and safe audio cues", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("suppresses historical ready drinks on first load and alerts once per newly ready drink", () => {
    const tracker = createReadyDrinkAlertTracker();

    // First load with one drink already ready produces zero alerts
    expect(
      tracker.observe({
        id: "order-1",
        revision: 3,
        items: [
          { id: "item-1", recipeKey: "latte", status: "ready" },
          { id: "item-2", recipeKey: "cold_brew", status: "preparing" },
        ],
      }),
    ).toEqual([]);

    // Reconnect or burst with equal/older revision produces zero alerts
    expect(
      tracker.observe({
        id: "order-1",
        revision: 2,
        items: [
          { id: "item-1", recipeKey: "latte", status: "ready" },
          { id: "item-2", recipeKey: "cold_brew", status: "ready" },
        ],
      }),
    ).toEqual([]);

    // Second drink transitions to ready -> alerts once for item-2 only
    expect(
      tracker.observe({
        id: "order-1",
        revision: 4,
        items: [
          { id: "item-1", recipeKey: "latte", status: "ready" },
          { id: "item-2", recipeKey: "cold_brew", status: "ready" },
        ],
      }),
    ).toEqual([{ orderId: "order-1", itemId: "item-2", recipeKey: "cold_brew" }]);

    // Duplicate delivery after reconnect does not re-alert
    expect(
      tracker.observe({
        id: "order-1",
        revision: 4,
        items: [
          { id: "item-1", recipeKey: "latte", status: "ready" },
          { id: "item-2", recipeKey: "cold_brew", status: "ready" },
        ],
      }),
    ).toEqual([]);
  });

  it("alerts when seeded from checkout initialOrder with received items that later become ready", () => {
    const tracker = createReadyDrinkAlertTracker({
      id: "order-2",
      revision: 1,
      items: [
        { id: "item-a", recipeKey: "latte", status: "received" },
        { id: "item-b", recipeKey: "espresso", status: "received" },
      ],
    });

    expect(
      tracker.observe({
        id: "order-2",
        revision: 3,
        items: [
          { id: "item-a", recipeKey: "latte", status: "ready" },
          { id: "item-b", recipeKey: "espresso", status: "preparing" },
        ],
      }),
    ).toEqual([{ orderId: "order-2", itemId: "item-a", recipeKey: "latte" }]);

    expect(
      tracker.observe({
        id: "order-2",
        revision: 3,
        items: [
          { id: "item-a", recipeKey: "latte", status: "ready" },
          { id: "item-b", recipeKey: "espresso", status: "preparing" },
        ],
      }),
    ).toEqual([]);
  });

  it("suppresses historical host queue orders and alerts once per newly arrived order", () => {
    const tracker = createNewOrderAlertTracker();

    expect(tracker.observe([{ id: "order-1" }, { id: "order-2" }])).toEqual([]);
    expect(tracker.observe([{ id: "order-1" }, { id: "order-2" }, { id: "order-3" }])).toEqual([
      { id: "order-3" },
    ]);
    expect(tracker.observe([{ id: "order-2" }, { id: "order-3" }])).toEqual([]);
    expect(tracker.observe([{ id: "order-1" }, { id: "order-3" }])).toEqual([]);
  });

  it("handles missing AudioContext, constructor errors, and blocked autoplay gracefully", async () => {
    expect(playForegroundCue("ready")).toBe(false);

    vi.stubGlobal("AudioContext", function ThrowingAudioContext() {
      throw new Error("Blocked");
    });
    expect(playForegroundCue("ready")).toBe(false);

    const start = vi.fn();
    const stop = vi.fn();
    const resume = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    const close = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "AudioContext",
      class FakeAudioContext {
        state = "suspended";
        currentTime = 0;
        destination = {};
        resume = resume;
        close = close;
        createOscillator() {
          return { type: "sine", frequency: { value: 0 }, connect: vi.fn(), start, stop, onended: null };
        }
        createGain() {
          return { gain: { value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
        }
      },
    );

    expect(() => playForegroundCue("new-order")).not.toThrow();
    await Promise.resolve();
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
