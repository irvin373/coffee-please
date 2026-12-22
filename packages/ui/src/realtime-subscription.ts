import { RealtimeClient, type RealtimeChannel } from "@supabase/realtime-js";

export interface RealtimePublicConfig {
  readonly supabaseUrl: string;
  readonly supabasePublishableKey: string;
}

export type RealtimeConnectionStatus = "connecting" | "connected" | "stale" | "denied";

interface RealtimeCredentialSuccess {
  readonly ok: true;
  readonly token: string;
  readonly topic: string;
  readonly expiresAt: string;
}

export interface SubscribeRealtimeTopicOptions {
  readonly publicConfig: RealtimePublicConfig;
  readonly topic: string;
  readonly credentialUrl: string;
  readonly onReconcile: () => void;
  readonly onStatusChange?: (status: RealtimeConnectionStatus) => void;
  readonly onCredentialDenied?: () => void;
  readonly refreshMarginMs?: number;
  readonly heartbeatIntervalMs?: number;
}

export interface RealtimeSubscriptionHandle {
  stop(): void;
}

const DEFAULT_REFRESH_MARGIN_MS = 45_000;
const RECONNECT_STEPS_MS = [1_000, 2_000, 5_000, 10_000];

function buildRealtimeEndpoint(supabaseUrl: string): string {
  const base = supabaseUrl.trim().replace(/\/+$/, "");
  return base.endsWith("/realtime/v1") ? base : `${base}/realtime/v1`;
}

type CredentialFetchOutcome =
  | { readonly kind: "ok"; readonly credential: RealtimeCredentialSuccess }
  | { readonly kind: "denied" }
  | { readonly kind: "unavailable" };

function isCredentialSuccess(
  value: unknown,
  expectedTopic: string,
): value is RealtimeCredentialSuccess {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record["ok"] === true &&
    typeof record["token"] === "string" &&
    record["token"].length > 0 &&
    record["topic"] === expectedTopic &&
    typeof record["expiresAt"] === "string" &&
    Number.isFinite(Date.parse(record["expiresAt"]))
  );
}

/**
 * Subscribe to one private, receive-only Realtime Broadcast topic.
 * Never schedules timed snapshot reads; reconciles on join, signal, reconnect,
 * foreground return, and online recovery.
 */
export function subscribeRealtimeTopic({
  publicConfig,
  topic,
  credentialUrl,
  onReconcile,
  onStatusChange,
  onCredentialDenied,
  refreshMarginMs = DEFAULT_REFRESH_MARGIN_MS,
  heartbeatIntervalMs,
}: SubscribeRealtimeTopicOptions): RealtimeSubscriptionHandle {
  const controller = new AbortController();
  let stopped = false;
  let denied = false;
  let initialReconcileTriggered = false;
  let client: RealtimeClient | null = null;
  let channel: RealtimeChannel | null = null;
  let cached: RealtimeCredentialSuccess | null = null;
  let cachedFetchedAt = 0;
  let inFlightCredential: Promise<CredentialFetchOutcome> | null = null;
  let closedRecoveryInFlight = false;
  let lastRecoveryToken: string | null = null;

  function setStatus(next: RealtimeConnectionStatus): void {
    if (!stopped) {
      onStatusChange?.(next);
    }
  }

  function triggerInitialFallbackReconcile(): void {
    if (!stopped && !initialReconcileTriggered) {
      initialReconcileTriggered = true;
      onReconcile();
    }
  }

  function triggerReconcile(): void {
    if (!stopped) {
      initialReconcileTriggered = true;
      onReconcile();
    }
  }

  function isTokenFresh(credential: RealtimeCredentialSuccess | null): credential is RealtimeCredentialSuccess {
    if (!credential) {
      return false;
    }
    const remainingMs = Date.parse(credential.expiresAt) - Date.now();
    if (remainingMs <= 0) {
      return false;
    }
    if (remainingMs > refreshMarginMs) {
      return true;
    }
    return Date.now() - cachedFetchedAt < 5_000;
  }

  async function fetchCredential(force = false): Promise<CredentialFetchOutcome> {
    if (stopped || denied) {
      return { kind: "denied" };
    }
    if (!force && isTokenFresh(cached)) {
      return { kind: "ok", credential: cached };
    }
    if (inFlightCredential) {
      return inFlightCredential;
    }

    const request = (async (): Promise<CredentialFetchOutcome> => {
      try {
        const response = await fetch(credentialUrl, {
          method: "GET",
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal: controller.signal,
        });
        if (stopped) {
          return { kind: "denied" };
        }
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          return { kind: "denied" };
        }
        if (!response.ok) {
          return { kind: "unavailable" };
        }
        const body: unknown = await response.json();
        if (!isCredentialSuccess(body, topic)) {
          return { kind: "denied" };
        }
        cached = body;
        cachedFetchedAt = Date.now();
        return { kind: "ok", credential: body };
      } catch {
        return { kind: "unavailable" };
      } finally {
        inFlightCredential = null;
      }
    })();

    inFlightCredential = request;
    return request;
  }

  async function teardownClient(): Promise<void> {
    const activeClient = client;
    const activeChannel = channel;
    client = null;
    channel = null;
    if (!activeClient) {
      return;
    }
    try {
      activeChannel?.unsubscribe?.().catch?.(() => undefined);
    } catch {
      // Ignore channel unsubscribe errors during stop or recovery.
    }
    try {
      await activeClient.disconnect();
    } catch {
      // Ignore disconnect errors during stop or recovery.
    }
  }

  function markDenied(): void {
    if (stopped || denied) {
      return;
    }
    denied = true;
    cached = null;
    cachedFetchedAt = 0;
    setStatus("denied");
    onCredentialDenied?.();
    triggerInitialFallbackReconcile();
    void teardownClient();
  }

  async function handleClosedChannel(): Promise<void> {
    if (stopped || denied || closedRecoveryInFlight) {
      return;
    }
    closedRecoveryInFlight = true;
    setStatus("stale");
    triggerInitialFallbackReconcile();

    try {
      const outcome = await fetchCredential(true);
      if (stopped || denied) {
        return;
      }
      if (outcome.kind === "denied") {
        markDenied();
        return;
      }
      if (
        outcome.kind === "ok" &&
        outcome.credential.token !== lastRecoveryToken
      ) {
        lastRecoveryToken = outcome.credential.token;
        await teardownClient();
        if (!stopped && !denied) {
          await openChannel(outcome.credential);
        }
      }
    } finally {
      closedRecoveryInFlight = false;
    }
  }

  async function openChannel(initialCredential: RealtimeCredentialSuccess): Promise<void> {
    if (stopped || denied) {
      return;
    }
    const nextClient = new RealtimeClient(buildRealtimeEndpoint(publicConfig.supabaseUrl), {
      params: { apikey: publicConfig.supabasePublishableKey },
      ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {}),
      reconnectAfterMs: (tries) =>
        RECONNECT_STEPS_MS[tries - 1] ?? RECONNECT_STEPS_MS[RECONNECT_STEPS_MS.length - 1]!,
      accessToken: async () => {
        const outcome = await fetchCredential(false);
        if (outcome.kind === "ok") {
          return outcome.credential.token;
        }
        if (outcome.kind === "denied") {
          markDenied();
          return null;
        }
        return cached && Date.parse(cached.expiresAt) > Date.now() ? cached.token : null;
      },
    });
    client = nextClient;
    await nextClient.setAuth(initialCredential.token);
    // Keep callback mode as source of truth on heartbeats.
    if (stopped || denied) {
      await teardownClient();
      return;
    }

    const nextChannel = nextClient.channel(topic, {
      config: {
        private: true,
        broadcast: { ack: false, self: false },
        presence: { enabled: false },
      },
    });
    channel = nextChannel;

    // Register broadcast listener BEFORE subscribing.
    nextChannel.on("broadcast", { event: "changed" }, () => {
      triggerReconcile();
    });

    nextChannel.subscribe((status) => {
      if (stopped || denied || channel !== nextChannel) {
        return;
      }
      if (status === "SUBSCRIBED") {
        lastRecoveryToken = null;
        setStatus("connected");
        triggerReconcile();
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        setStatus("stale");
        triggerInitialFallbackReconcile();
      } else if (status === "CLOSED") {
        void handleClosedChannel();
      }
    });
  }

  function handleVisibilityChange(): void {
    if (!stopped && !denied && document.visibilityState === "visible") {
      triggerReconcile();
    }
  }

  function handleOnline(): void {
    if (!stopped && !denied) {
      triggerReconcile();
    }
  }

  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("online", handleOnline);

  setStatus("connecting");
  void (async () => {
    const outcome = await fetchCredential(false);
    if (stopped) {
      return;
    }
    if (outcome.kind === "denied") {
      markDenied();
      return;
    }
    if (outcome.kind === "unavailable") {
      setStatus("stale");
      triggerInitialFallbackReconcile();
      return;
    }
    await openChannel(outcome.credential);
  })();

  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      controller.abort();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("online", handleOnline);
      void teardownClient();
    },
  };
}
