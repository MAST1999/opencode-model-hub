import { describe, expect, test } from "bun:test"
import {
  errorSnapshot,
  formatAge,
  formatBar,
  formatClock,
  formatReset,
  isAuthFailure,
  isQuotaSuccess,
  normalizeResetTime,
  parseQuotaResponse,
  peakStatus,
  quotaErrorMessage,
  remainingTone,
} from "../usage.js"

/**
 * Fixtures are real captured responses:
 * - max-plan: live capture from api.z.ai (2026-11-23), TOKENS_LIMIT 5h +
 *   TIME_LIMIT MCP window with usageDetails.
 * - credit-plan: lite-tier capture from oh-my-pi PR #8570 (bigmodel.cn).
 * - legacy: percentage-only capture from coding-plan-monitor (Mar 2026).
 */
const maxPlanResponse = {
  code: 200,
  msg: "Operation successful",
  data: {
    limits: [
      {
        type: "TIME_LIMIT",
        unit: 5,
        number: 1,
        usage: 4000,
        currentValue: 111,
        remaining: 3889,
        percentage: 2,
        nextResetTime: 1795464596998,
        usageDetails: [
          { modelCode: "search-prime", usage: 39 },
          { modelCode: "web-reader", usage: 33 },
          { modelCode: "zread", usage: 39 },
        ],
      },
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 82, nextResetTime: 1795439869638 },
    ],
    level: "max",
  },
  success: true,
}

const creditPlanResponse = {
  success: true,
  data: {
    level: "lite",
    limits: [
      { type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 2000, currentValue: 30, remaining: 1969, percentage: 1, nextResetTime: 1786736436792 },
      { type: "CREDIT_LIMIT", unit: 6, number: 1, usage: 10000, currentValue: 30, remaining: 9969, percentage: 1, nextResetTime: 1787323156998 },
    ],
  },
}

const legacyResponse = {
  code: 200,
  msg: "操作成功",
  data: {
    limits: [
      { type: "TIME_LIMIT", percentage: 33, nextResetTime: 1774663282997 },
      { type: "TOKENS_LIMIT", percentage: 32, nextResetTime: 1773734366338 },
    ],
    level: "pro",
  },
  success: true,
}

describe("parseQuotaResponse", () => {
  test("max plan: 5h window first, MCP window second, level passthrough", () => {
    const { level, windows } = parseQuotaResponse(maxPlanResponse)
    expect(level).toBe("max")
    expect(windows.map((window) => window.id)).toEqual(["5h", "mcp"])
    const fiveHour = windows[0]
    expect(fiveHour.kind).toBe("coding")
    expect(fiveHour.usedPercent).toBe(82)
    expect(fiveHour.remainingPercent).toBe(18)
    expect(fiveHour.resetAt).toBe(1795439869638)
    const mcp = windows[1]
    expect(mcp.kind).toBe("mcp")
    expect(mcp.usedPercent).toBe(2)
    expect(mcp.remaining).toBe(3889)
    expect(mcp.quota).toBe(4000)
  })

  test("credit plan: 5h and weekly windows with counters", () => {
    const { level, windows } = parseQuotaResponse(creditPlanResponse)
    expect(level).toBe("lite")
    expect(windows.map((window) => window.id)).toEqual(["5h", "weekly"])
    expect(windows[1].label).toBe("Weekly")
    expect(windows[1].remaining).toBe(9969)
    expect(windows[1].remainingPercent).toBe(99)
  })

  test("legacy percentage-only: first coding window becomes 5h, TIME_LIMIT becomes MCP", () => {
    const { level, windows } = parseQuotaResponse(legacyResponse)
    expect(level).toBe("pro")
    expect(windows.map((window) => window.id)).toEqual(["5h", "mcp"])
    expect(windows[0].remainingPercent).toBe(68)
  })

  test("computes percentage from counters when absent", () => {
    const { windows } = parseQuotaResponse({
      success: true,
      data: { level: "pro", limits: [{ type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 200, currentValue: 50 }] },
    })
    expect(windows[0].usedPercent).toBe(25)
    expect(windows[0].remainingPercent).toBe(75)
  })

  test("garbage input yields empty windows without throwing", () => {
    expect(parseQuotaResponse(undefined).windows).toEqual([])
    expect(parseQuotaResponse({ success: true, data: {} }).windows).toEqual([])
    expect(parseQuotaResponse({ data: { limits: ["nope", 3, null] } }).windows).toEqual([])
  })
})

describe("envelope handling", () => {
  test("success detection ignores HTTP status semantics", () => {
    expect(isQuotaSuccess({ success: true })).toBe(true)
    expect(isQuotaSuccess({ code: 200 })).toBe(true)
    expect(isQuotaSuccess({ code: 0 })).toBe(true)
    expect(isQuotaSuccess({ success: false, code: 500, msg: "404 NOT_FOUND" })).toBe(false)
  })

  test("auth failures are recognized across locales", () => {
    expect(isAuthFailure({ code: 401 })).toBe(true)
    expect(isAuthFailure({ code: 1000, msg: "token expired or incorrect" })).toBe(true)
    expect(isAuthFailure({ code: 500, msg: "身份验证失败。" })).toBe(true)
    expect(isAuthFailure({ code: 200, msg: "Ok" })).toBe(false)
  })

  test("error message extraction", () => {
    expect(quotaErrorMessage({ code: 500, msg: "404 NOT_FOUND" })).toBe("404 NOT_FOUND (code 500)")
    expect(quotaErrorMessage({})).toBe("unexpected response")
  })
})

describe("reset time normalization", () => {
  test("milliseconds pass through, seconds are scaled", () => {
    expect(normalizeResetTime(1795439869638)).toBe(1795439869638)
    expect(normalizeResetTime(1795439869)).toBe(1795439869000)
    expect(normalizeResetTime("2026-11-23T15:00:00Z")).toBe(Date.parse("2026-11-23T15:00:00Z"))
    expect(normalizeResetTime(undefined)).toBe(null)
    expect(normalizeResetTime(0)).toBe(null)
  })
})

describe("local-timezone formatting", () => {
  test("formatClock renders local HH:MM", () => {
    const epoch = Date.UTC(2026, 10, 23, 23, 5, 0) // 23:05 UTC
    const expected = `${String(new Date(epoch).getHours()).padStart(2, "0")}:${String(new Date(epoch).getMinutes()).padStart(2, "0")}`
    expect(formatClock(epoch)).toBe(expected)
  })

  test("formatReset: today shows clock, this week adds weekday, later adds date", () => {
    const now = Date.UTC(2026, 10, 23, 10, 0, 0)
    const today = Date.UTC(2026, 10, 23, 22, 30, 0)
    const inThreeDays = now + 3 * 86_400_000
    const inThreeWeeks = now + 21 * 86_400_000

    const todayDate = new Date(today)
    const todayClock = `${String(todayDate.getHours()).padStart(2, "0")}:${String(todayDate.getMinutes()).padStart(2, "0")}`
    expect(formatReset(today, now)).toBe(todayClock)

    const threeDaysDate = new Date(inThreeDays)
    const threeDaysClock = `${String(threeDaysDate.getHours()).padStart(2, "0")}:${String(threeDaysDate.getMinutes()).padStart(2, "0")}`
    expect(formatReset(inThreeDays, now)).toBe(
      `${threeDaysDate.toLocaleDateString(undefined, { weekday: "short" })} ${threeDaysClock}`,
    )

    const threeWeeksDate = new Date(inThreeWeeks)
    const threeWeeksClock = `${String(threeWeeksDate.getHours()).padStart(2, "0")}:${String(threeWeeksDate.getMinutes()).padStart(2, "0")}`
    expect(formatReset(inThreeWeeks, now)).toBe(
      `${threeWeeksDate.toLocaleDateString(undefined, { month: "short" })} ${threeWeeksDate.getDate()} ${threeWeeksClock}`,
    )
  })

  test("formatReset: past resets render as now", () => {
    expect(formatReset(Date.now() - 1000, Date.now())).toBe("now")
  })
})

describe("peak hours (Mon–Fri 14:00–18:00 SGT, fixed UTC+8)", () => {
  // 2026-11-23 is a Monday; SGT = UTC+8, so 14:00 SGT == 06:00 UTC.
  const monday = (h: number, m: number) => Date.UTC(2026, 10, 23, h, m)

  test("weekday inside the window is peak", () => {
    expect(peakStatus(monday(6, 0)).peak).toBe(true)
    expect(peakStatus(monday(9, 59)).peak).toBe(true)
  })

  test("boundaries: 14:00 inclusive, 18:00 exclusive", () => {
    expect(peakStatus(monday(5, 59)).peak).toBe(false)
    expect(peakStatus(monday(6, 0)).peak).toBe(true)
    expect(peakStatus(monday(9, 59)).peak).toBe(true)
    expect(peakStatus(monday(10, 0)).peak).toBe(false)
  })

  test("friday evening, weekends are never peak", () => {
    expect(peakStatus(Date.UTC(2026, 10, 27, 10, 0)).peak).toBe(false) // Fri 18:00 SGT
    expect(peakStatus(Date.UTC(2026, 10, 28, 6, 0)).peak).toBe(false) // Sat 14:00 SGT
    expect(peakStatus(Date.UTC(2026, 10, 29, 7, 0)).peak).toBe(false) // Sun 15:00 SGT
  })

  test("labels carry the billing multiplier", () => {
    expect(peakStatus(monday(6, 0)).label).toBe("peak 1×")
    expect(peakStatus(monday(3, 0)).label).toBe("off-peak 0.5×")
  })
})

describe("display helpers", () => {
  test("formatBar fills by remaining share", () => {
    expect(formatBar(100, 4)).toBe("████")
    expect(formatBar(0, 4)).toBe("░░░░")
    expect(formatBar(50, 4)).toBe("██░░")
    expect(formatBar(125, 4)).toBe("████")
  })

  test("remainingTone thresholds", () => {
    expect(remainingTone(80)).toBe("success")
    expect(remainingTone(50)).toBe("success")
    expect(remainingTone(49)).toBe("warning")
    expect(remainingTone(25)).toBe("warning")
    expect(remainingTone(10)).toBe("error")
  })

  test("formatAge buckets", () => {
    const now = Date.now()
    expect(formatAge(now - 5_000, now)).toBe("just now")
    expect(formatAge(now - 120_000, now)).toBe("2m ago")
    expect(formatAge(now - 7_200_000, now)).toBe("2h ago")
  })

  test("errorSnapshot shape", () => {
    const snapshot = errorSnapshot("boom", 123, "api.z.ai")
    expect(snapshot.ok).toBe(false)
    expect(snapshot.windows).toEqual([])
    expect(snapshot.error).toBe("boom")
    expect(snapshot.fetchedAt).toBe(123)
  })
})
