/**
 * Abort/timeout helpers. Each provider attempt gets its own signal that aborts when
 * the caller aborts OR the attempt times out, so a slow on-device model can't hang a request.
 */

export interface AttemptSignal {
  signal: AbortSignal;
  timedOut(): boolean;
  /** Stop the timeout clock (e.g. once a stream has produced its first chunk). */
  clearTimer(): void;
  /** Release listeners. Always call when the attempt is finished. */
  dispose(): void;
}

export function createAttemptSignal(parent: AbortSignal | undefined, timeoutMs: number): AttemptSignal {
  const controller = new AbortController();
  let didTimeout = false;

  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent?.aborted) controller.abort(parent.reason);
  else parent?.addEventListener("abort", onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          didTimeout = true;
          controller.abort(new DOMException(`Timed out after ${timeoutMs}ms`, "TimeoutError"));
        }, timeoutMs)
      : undefined;

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    clearTimer,
    dispose() {
      clearTimer();
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/** Reject as soon as `signal` aborts, even if `promise` ignores the signal. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}
