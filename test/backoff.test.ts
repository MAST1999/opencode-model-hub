import { describe, expect, test } from "bun:test"
import {
  BACKOFF_INITIAL_MS,
  BACKOFF_MAX_MS,
  UNSUPPORTED_RETRY_AT,
  backoffDelayMs,
  canAttempt,
  recordFailure,
  recordSuccess,
  retryAfterMsOf,
  retryInSeconds,
} from "../backoff.js"

const T0 = Date.UTC(2026, 11, 26, 12, 0, 0)

describe("per-provider exponential backoff (fake clock)", () => {
  test("doubles from 30s to a 15 minute cap and resets on success", () => {
    expect(BACKOFF_INITIAL_MS).toBe(30_000)
    expect(BACKOFF_MAX_MS).toBe(15 * 60_000)
    expect(backoffDelayMs(1)).toBe(30_000)
    expect(backoffDelayMs(2)).toBe(60_000)
    expect(backoffDelayMs(3)).toBe(120_000)
    expect(backoffDelayMs(10)).toBe(15 * 60_000)

    let state = recordFailure(undefined, T0, "network")
    expect(state.failures).toBe(1)
    expect(canAttempt(state, T0 + 29_999)).toBe(false)
    expect(canAttempt(state, T0 + 30_000)).toBe(true)
    expect(retryInSeconds(state, T0)).toBe(30)

    state = recordFailure(state, T0 + 30_000, "network")
    expect(state.nextAt).toBe(T0 + 90_000)
    expect(canAttempt(state, T0 + 89_999)).toBe(false)
    expect(canAttempt(state, T0 + 90_000)).toBe(true)

    expect(recordSuccess()).toBeUndefined()
    expect(canAttempt(recordSuccess(), T0)).toBe(true)
  })

  test("respects Retry-After in seconds or HTTP date", () => {
    expect(retryAfterMsOf("45", T0)).toBe(45_000)
    expect(retryAfterMsOf("99999", T0)).toBe(BACKOFF_MAX_MS)
    expect(retryAfterMsOf(new Date(T0 + 75_000).toUTCString(), T0)).toBe(75_000)
    expect(retryAfterMsOf("not-a-date", T0)).toBeNull()

    const state = recordFailure(undefined, T0, "rate limited", 120_000)
    expect(state.nextAt).toBe(T0 + 120_000)
    expect(canAttempt(state, T0 + 119_999)).toBe(false)
    expect(canAttempt(state, T0 + 120_000)).toBe(true)
  })

  test("unsupported adapters never get automatic retries", () => {
    const state = recordFailure(undefined, T0, "no supported quota API", null, true)
    expect(state.nextAt).toBe(UNSUPPORTED_RETRY_AT)
    expect(canAttempt(state, T0 + 365 * 86_400_000)).toBe(false)
  })
})