const BASE_BACKOFF_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

/** Delay between provider retries; resolves early when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const onAbort = (): void => {
    clearTimeout(timer);
    resolve();
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, Math.max(0, ms));
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

/** Jittered exponential backoff in [0.5 * base * 2^attempt, base * 2^attempt], capped at 30s. */
export function retryBackoffMs(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt), MAX_RETRY_DELAY_MS);
  const jitter = 0.5 + Math.min(Math.max(random(), 0), 1) * 0.5;
  return Math.min(Math.max(0, Math.round(exp * jitter)), MAX_RETRY_DELAY_MS);
}

/** Parse a Retry-After header (seconds or HTTP date), capped at 30s; falls back to jittered backoff. */
export function parseRetryAfter(
  value: string | null,
  attempt = 0,
  random: () => number = Math.random,
): number {
  const trimmed = value?.trim();
  if (!trimmed) return retryBackoffMs(attempt, random);
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(seconds * 1000, 0), MAX_RETRY_DELAY_MS);
  }
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) {
    return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_DELAY_MS);
  }
  return retryBackoffMs(attempt, random);
}
