export interface ReadyDrinkSnapshotItem {
  readonly id: string;
  readonly recipeKey: string;
  readonly status: string;
}

export interface ReadyDrinkSnapshot {
  readonly id: string;
  readonly revision: number;
  readonly items: readonly ReadyDrinkSnapshotItem[];
}

export interface ReadyDrinkAlert {
  readonly orderId: string;
  readonly itemId: string;
  readonly recipeKey: string;
}

/**
 * Deduplicate foreground ready-drink alerts per order item transition.
 * Suppresses historical ready items on first loaded snapshot; alerts immediately
 * when seeded from a checkout snapshot whose drinks started before "ready".
 */
export function createReadyDrinkAlertTracker(initialOrder?: ReadyDrinkSnapshot) {
  let seeded = false;
  let highestRevision = -Infinity;
  const alertedKeys = new Set<string>();

  function seedFrom(order: ReadyDrinkSnapshot): void {
    seeded = true;
    highestRevision = order.revision;
    for (const item of order.items) {
      if (item.status === "ready") {
        alertedKeys.add(`${order.id}:${item.id}:ready`);
      }
    }
  }

  if (initialOrder) {
    seedFrom(initialOrder);
  }

  return {
    observe(order: ReadyDrinkSnapshot): readonly ReadyDrinkAlert[] {
      if (!seeded) {
        seedFrom(order);
        return [];
      }
      if (order.revision < highestRevision) {
        return [];
      }
      highestRevision = order.revision;

      const freshAlerts: ReadyDrinkAlert[] = [];
      for (const item of order.items) {
        if (item.status !== "ready") {
          continue;
        }
        const key = `${order.id}:${item.id}:ready`;
        if (!alertedKeys.has(key)) {
          alertedKeys.add(key);
          freshAlerts.push({
            orderId: order.id,
            itemId: item.id,
            recipeKey: item.recipeKey,
          });
        }
      }
      return freshAlerts;
    },
  };
}

export interface OrderIdentity {
  readonly id: string;
}

/**
 * Suppress historical queue orders on initial load and alert once per newly arrived order ID.
 */
export function createNewOrderAlertTracker() {
  let seeded = false;
  const seenOrderIds = new Set<string>();

  return {
    observe<T extends OrderIdentity>(orders: readonly T[]): readonly T[] {
      if (!seeded) {
        seeded = true;
        for (const order of orders) {
          seenOrderIds.add(order.id);
        }
        return [];
      }

      const arrived: T[] = [];
      for (const order of orders) {
        if (!seenOrderIds.has(order.id)) {
          seenOrderIds.add(order.id);
          arrived.push(order);
        }
      }
      return arrived;
    },
  };
}

type AudioContextConstructor = new () => {
  state: string;
  currentTime: number;
  destination: AudioNode;
  resume(): Promise<void>;
  close(): Promise<void>;
  createOscillator(): OscillatorNode;
  createGain(): GainNode;
};

/**
 * Best-effort foreground audio cue. Never assumes autoplay succeeds;
 * visual notifications remain authoritative when audio is unavailable or blocked.
 */
export function playForegroundCue(kind: "ready" | "new-order"): boolean {
  if (typeof window === "undefined" && typeof globalThis === "undefined") {
    return false;
  }
  const host = globalThis as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  const AudioCtx = host.AudioContext ?? host.webkitAudioContext;
  if (!AudioCtx) {
    return false;
  }

  try {
    const context = new AudioCtx();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = kind === "ready" ? 880 : 660;
    gain.gain.setValueAtTime(0.08, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.18);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.onended = () => {
      void context.close().catch(() => undefined);
    };
    if (context.state === "suspended") {
      void context.resume().catch(() => {
        void context.close().catch(() => undefined);
      });
    }
    oscillator.start(context.currentTime);
    oscillator.stop(context.currentTime + 0.2);
    return true;
  } catch {
    return false;
  }
}
