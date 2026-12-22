interface SnapshotHandlers<T> {
  read(signal: AbortSignal): Promise<T>;
  accept(snapshot: T): void;
  onError?(error: unknown): void;
}

/**
 * Reconcile after an explicit notification or manual refresh, never on a timer.
 * The caller owns the subscription and guards snapshot revisions.
 */
export function createSnapshotReconciler<T>({ read, accept, onError }: SnapshotHandlers<T>) {
  const controller = new AbortController();
  let requested = false;
  let running: Promise<void> | undefined;

  return {
    request(): Promise<void> {
      if (controller.signal.aborted) return Promise.resolve();
      requested = true;
      // Defer the first read to combine notifications delivered in one turn.
      return running ??= Promise.resolve().then(async () => {
        try {
          while (requested && !controller.signal.aborted) {
            requested = false;
            try {
              const snapshot = await read(controller.signal);
              if (!controller.signal.aborted) accept(snapshot);
            } catch (error) {
              if (!controller.signal.aborted) onError?.(error);
            }
          }
        } finally {
          running = undefined;
        }
      });
    },
    stop(): void {
      requested = false;
      controller.abort();
    },
  };
}
