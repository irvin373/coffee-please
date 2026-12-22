import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeRealtimeTopic, type RealtimeConnectionStatus } from "../realtime-subscription.js";

interface FakeChannel {
  topic: string;
  options: Record<string, unknown>;
  bindings: Array<{ type: string; filter: Record<string, unknown>; callback: () => void }>;
  subscribeCallback?: (status: string, err?: Error) => void;
  eventsBeforeSubscribe: string[];
  on: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
}

interface FakeClient {
  url: string;
  options: Record<string, unknown>;
  channels: FakeChannel[];
  channel: ReturnType<typeof vi.fn>;
  setAuth: ReturnType<typeof vi.fn>;
  removeChannel: ReturnType<typeof vi.fn>;
  removeAllChannels: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

const mockState = vi.hoisted(() => ({
  clients: [] as FakeClient[],
}));

vi.mock("@supabase/realtime-js", () => {
  class MockRealtimeClient {
    url: string;
    options: Record<string, unknown>;
    channels: FakeChannel[] = [];
    accessTokenValue: string | null = null;
    channel = vi.fn((topic: string, options: Record<string, unknown>) => {
      const ch: FakeChannel = {
        topic,
        options,
        bindings: [],
        eventsBeforeSubscribe: [],
        on: vi.fn((type: string, filter: Record<string, unknown>, callback: () => void) => {
          ch.bindings.push({ type, filter, callback });
          if (!ch.subscribeCallback) {
            ch.eventsBeforeSubscribe.push(`${type}:${String(filter.event ?? "")}`);
          }
          return ch;
        }),
        subscribe: vi.fn((callback: (status: string, err?: Error) => void) => {
          ch.subscribeCallback = callback;
          return ch;
        }),
        unsubscribe: vi.fn().mockResolvedValue("ok"),
      };
      this.channels.push(ch);
      return ch;
    });
    setAuth = vi.fn(async (token?: string | null) => {
      const next = token ?? (await (this.options.accessToken as (() => Promise<string | null>) | undefined)?.());
      this.accessTokenValue = next ?? null;
    });
    removeChannel = vi.fn(async (ch: FakeChannel) => {
      this.channels = this.channels.filter((item) => item !== ch);
      return "ok";
    });
    removeAllChannels = vi.fn(async () => {
      this.channels = [];
      return [];
    });
    disconnect = vi.fn(async () => "ok");

    constructor(url: string, options: Record<string, unknown>) {
      this.url = url;
      this.options = options;
      mockState.clients.push(this as unknown as FakeClient);
    }
  }

  return { RealtimeClient: MockRealtimeClient };
});

const publicConfig = {
  supabaseUrl: "http://127.0.0.1:54321",
  supabasePublishableKey: "sb_publishable_test_key",
};

function makeCredential(topic: string, offsetMs = 300_000, token = "jwt-token-1") {
  return {
    ok: true as const,
    token,
    topic,
    expiresAt: new Date(Date.now() + offsetMs).toISOString(),
  };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("subscribeRealtimeTopic", () => {
  beforeEach(() => {
    mockState.clients.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T18:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("registers private receive-only broadcast listener before subscribing, reconciles on join/signal/reconnect/foreground, and never polls while idle", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(makeCredential("coffee:order:order-1")));
    vi.stubGlobal("fetch", fetchMock);

    const onReconcile = vi.fn();
    const statuses: RealtimeConnectionStatus[] = [];

    const sub = subscribeRealtimeTopic({
      publicConfig,
      topic: "coffee:order:order-1",
      credentialUrl: "/api/guest/orders/order-1/realtime",
      onReconcile,
      onStatusChange: (status) => statuses.push(status),
    });

    await flushMicrotasks();
    expect(mockState.clients).toHaveLength(1);
    const client = mockState.clients[0]!;
    expect(client.url).toBe("http://127.0.0.1:54321/realtime/v1");
    expect(client.options.params).toEqual({ apikey: "sb_publishable_test_key" });

    const channel = client.channels[0]!;
    expect(channel.topic).toBe("coffee:order:order-1");
    expect(channel.options).toEqual({
      config: {
        private: true,
        broadcast: { ack: false, self: false },
        presence: { enabled: false },
      },
    });
    expect(channel.eventsBeforeSubscribe).toEqual(["broadcast:changed"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Initial subscribe triggers reconciliation
    channel.subscribeCallback!("SUBSCRIBED");
    expect(statuses.at(-1)).toBe("connected");
    expect(onReconcile).toHaveBeenCalledTimes(1);

    // Token stays cached while fresh (>45s remaining)
    await (client.options.accessToken as () => Promise<string | null>)();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advancing idle clock by 5 minutes schedules zero HTTP reads
    vi.advanceTimersByTime(5 * 60_000);
    await flushMicrotasks();
    expect(onReconcile).toHaveBeenCalledTimes(1);

    // Broadcast signal triggers reconcile
    channel.bindings[0]!.callback();
    expect(onReconcile).toHaveBeenCalledTimes(2);

    // Reconnect (subsequent SUBSCRIBED) triggers reconcile
    channel.subscribeCallback!("SUBSCRIBED");
    expect(onReconcile).toHaveBeenCalledTimes(3);

    // Foreground visibilitychange and online events trigger reconcile
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    expect(onReconcile).toHaveBeenCalledTimes(5);

    // Near expiry (<45s remaining), accessToken callback refreshes credential
    vi.setSystemTime(new Date("2026-12-21T18:04:20.000Z"));
    fetchMock.mockResolvedValueOnce(Response.json(makeCredential("coffee:order:order-1", 300_000, "jwt-token-2")));
    const refreshed = await (client.options.accessToken as () => Promise<string | null>)();
    expect(refreshed).toBe("jwt-token-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    sub.stop();
    expect(client.disconnect).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onReconcile).toHaveBeenCalledTimes(5);
  });

  it("refuses mismatched topics and stops without retry loops on 401/403/404 credential denial", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: false, code: "GUEST_ACCESS_DENIED" }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const onReconcile = vi.fn();
    const onCredentialDenied = vi.fn();
    const statuses: RealtimeConnectionStatus[] = [];

    const sub = subscribeRealtimeTopic({
      publicConfig,
      topic: "coffee:order:order-1",
      credentialUrl: "/api/guest/orders/order-1/realtime",
      onReconcile,
      onStatusChange: (status) => statuses.push(status),
      onCredentialDenied,
    });

    await flushMicrotasks();
    expect(statuses.at(-1)).toBe("denied");
    expect(onCredentialDenied).toHaveBeenCalledTimes(1);
    expect(onReconcile).toHaveBeenCalledTimes(1);
    expect(mockState.clients).toHaveLength(0);
    vi.advanceTimersByTime(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    sub.stop();

    // Mismatched topic in credential payload is rejected
    fetchMock.mockResolvedValueOnce(Response.json(makeCredential("coffee:host")));
    const mismatchDenied = vi.fn();
    const mismatchReconcile = vi.fn();
    const sub2 = subscribeRealtimeTopic({
      publicConfig,
      topic: "coffee:menu",
      credentialUrl: "/api/guest/realtime/menu",
      onReconcile: mismatchReconcile,
      onCredentialDenied: mismatchDenied,
    });
    await flushMicrotasks();
    expect(mismatchDenied).toHaveBeenCalledTimes(1);
    expect(mismatchReconcile).toHaveBeenCalledTimes(1);
    expect(mockState.clients).toHaveLength(0);
    sub2.stop();
  });

  it("falls back to one initial HTTP reconcile on CHANNEL_ERROR and disconnects permanently if server closes after revocation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(makeCredential("coffee:order:order-1")))
      .mockResolvedValueOnce(Response.json({ ok: false, code: "GUEST_ACCESS_DENIED" }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const onReconcile = vi.fn();
    const onCredentialDenied = vi.fn();
    const statuses: RealtimeConnectionStatus[] = [];

    const sub = subscribeRealtimeTopic({
      publicConfig,
      topic: "coffee:order:order-1",
      credentialUrl: "/api/guest/orders/order-1/realtime",
      onReconcile,
      onStatusChange: (status) => statuses.push(status),
      onCredentialDenied,
    });

    await flushMicrotasks();
    const client = mockState.clients[0]!;
    const channel = client.channels[0]!;

    channel.subscribeCallback!("CHANNEL_ERROR");
    expect(statuses.at(-1)).toBe("stale");
    expect(onReconcile).toHaveBeenCalledTimes(1);

    // Server-initiated CLOSED checks credential renewal once; denial stops the client permanently
    channel.subscribeCallback!("CLOSED");
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(statuses.at(-1)).toBe("denied");
    expect(onCredentialDenied).toHaveBeenCalledTimes(1);
    expect(client.disconnect).toHaveBeenCalledTimes(1);

    sub.stop();
  });
});
