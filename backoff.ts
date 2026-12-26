/**
 * Per-provider exponential retry backoff for Model Hub fetches.
 * Pure and fake-clock testable: the caller supplies `now` from Date.now().
 *
 * A failed provider is not retried until its backoff expires, even when a
 * forced refresh, post-turn refresh or a client UI timer asks again. A stale
 * reading may be shown only with `stale: true` and never as a fresh quota.
 */

export const BACKOFF_INITIAL_MS = 30_000
export const BACKOFF_MAX_MS = 15 * 60_000
/** Providers with no supported quota API never get automatic retries. */
export const UNSUPPORTED_RETRY_AT = Number.POSITIVE_INFINITY

export type BackoffState = {
  /** Consecutive failed attempts; success resets it. */
  failures: number
  /** Earliest epoch ms at which another automatic or forced attempt may start. */
  nextAt: number
  /** Last failure description, for surfacing a muted retry hint. */
  reason: string
}

/** Parses an HTTP Retry-After value (delta seconds or HTTP date), capped at BACKOFF_MAX_MS. */
export function retryAfterMsOf(value: string | null | undefined, now: number): number | null {
  if (typeof value !== "string" || !value.trim()) return null
  const trimmed = value.trim()
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(BACKOFF_MAX_MS, Math.round(seconds * 1000))
  const date = Date.parse(trimmed)
  if (Number.isFinite(date)) return Math.min(BACKOFF_MAX_MS, Math.max(0, date - now))
  return null
}

/** Exponential delay: 30s, 60s, 120s … capped at 15 min, with Retry-After taking precedence. */
export function backoffDelayMs(failures: number, retryAfterMs: number | null = null): number {
  const attempt = Math.max(1, Math.floor(failures))
  const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_INITIAL_MS * Math.pow(2, attempt - 1))
  if (retryAfterMs === null || !Number.isFinite(retryAfterMs)) return exponential
  return Math.min(BACKOFF_MAX_MS, Math.max(exponential, Math.max(0, retryAfterMs)))
}

/** True when the provider may be fetched at `now` (forced and auto share this gate). */
export function canAttempt(state: BackoffState | undefined, now: number): boolean {
  return state === undefined || now >= state.nextAt
}

/** Seconds remaining before another attempt, rounded up; 0 when due. */
export function retryInSeconds(state: BackoffState | undefined, now: number): number {
  if (state === undefined || !Number.isFinite(state.nextAt)) return 0
  return Math.max(0, Math.ceil((state.nextAt - now) / 1000))
}

/** Records a failure and returns the new state. `permanent` disables automatic retries. */
export function recordFailure(
  previous: BackoffState | undefined,
  now: number,
  reason: string,
  retryAfterMs: number | null = null,
  permanent: boolean = false,
): BackoffState {
  const failures = (previous?.failures ?? 0) + 1
  return {
    failures,
    nextAt: permanent ? UNSUPPORTED_RETRY_AT : now + backoffDelayMs(failures, retryAfterMs),
    reason,
  }
}

/** Success clears the provider's backoff. */
export function recordSuccess(): undefined {
  return undefined
}