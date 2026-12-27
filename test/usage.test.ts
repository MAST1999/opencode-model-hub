import { describe, expect, test } from "bun:test"
import type { UsageWindow } from "../rpc.js"
import { peakWindowLabel } from "../peak.js"
import {
  DEFAULT_PROVIDER_IDS,
  RESET_SETTLE_MS,
  WEEKDAYS,
  errorSnapshot,
  formatAge,
  formatBar,
  formatClock,
  formatReset,
  formatResetWith,
  isAuthFailure,
  isQuotaSuccess,
  isRpcUnavailable,
  matchesWidgetProvider,
  normalizeResetTime,
  parseQuotaResponse,
  peakStatus,
  DEFAULT_ZAI_PEAK_SCHEDULE,
  pendingReset,
  quotaErrorMessage,
  remainingTone,
  rpcFailureMessage,
  tightestWindow,
  usageToolText,
  widgetProviderIDs,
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

  test("formatResetWith takes every name from the caller", () => {
    const now = Date.UTC(2026, 10, 23, 10, 0, 0)
    const names = { clock: () => "14:32", weekday: () => "Tue", date: () => "Nov 30" }
    expect(formatResetWith(names, now + 3_600_000, now)).toBe("14:32")
    expect(formatResetWith(names, now + 3 * 86_400_000, now)).toBe("Tue 14:32")
    expect(formatResetWith(names, now + 21 * 86_400_000, now)).toBe("Nov 30 14:32")
    expect(formatResetWith(names, now - 1000, now)).toBe("now")
  })

  test("formatResetWith with the TUI's own names writes what formatReset writes", () => {
    const now = Date.UTC(2026, 10, 23, 10, 0, 0)
    const names = {
      clock: formatClock,
      weekday: (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short" }),
      date: (ms: number) => `${new Date(ms).toLocaleDateString(undefined, { month: "short" })} ${new Date(ms).getDate()}`,
    }
    for (const resetAt of [now + 60_000, now + 2 * 86_400_000, now + 30 * 86_400_000]) {
      expect(formatResetWith(names, resetAt, now)).toBe(formatReset(resetAt, now))
    }
    expect(WEEKDAYS).toHaveLength(7)
    expect(WEEKDAYS[0]).toBe("Sun")
  })
})

describe("the Desktop part's RPC answers", () => {
  // The shapes OpenCode Desktop 2.6.1 answered with on 2026-12-18 (DECISIONS.md, D20).
  const failed = (type: string, message: string) => ({
    ok: false,
    status: 400,
    text: JSON.stringify({ _tag: "RpcError", type, message }),
    json: { _tag: "RpcError", type, message },
    error: message,
  })
  const unavailable = failed("rpc.unavailable", "RPC is unavailable: zai.usage")
  const unknownMethod = failed("rpc.method_not_found", "Unknown RPC method: zai.usage.nope")
  const transport = { ok: false, status: 0, text: "", error: "Transport: Failed to fetch" }

  test("only rpc.unavailable is worth asking again", () => {
    expect(isRpcUnavailable(unavailable)).toBe(true)
    // Without its body, the server's message says the same.
    expect(isRpcUnavailable({ ok: false, status: 400, text: "", error: "RPC is unavailable: zai.usage" })).toBe(true)
    expect(isRpcUnavailable(unknownMethod)).toBe(false)
    expect(isRpcUnavailable(transport)).toBe(false)
    expect(isRpcUnavailable({ ...unavailable, ok: true })).toBe(false)
  })

  test("the failure reads the server's message, else the transport's, else the status", () => {
    expect(rpcFailureMessage(unavailable)).toBe("RPC is unavailable: zai.usage")
    expect(rpcFailureMessage(unknownMethod)).toBe("Unknown RPC method: zai.usage.nope")
    expect(rpcFailureMessage(transport)).toBe("Transport: Failed to fetch")
    expect(rpcFailureMessage({ ok: false, status: 503, text: "" })).toBe("http status: 503")
    expect(rpcFailureMessage({ ok: false, status: 0, text: "" })).toBe("usage unavailable")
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

  test("labels carry the current credits-plan rates and times to change", () => {
    const peak = peakStatus(monday(6, 0))
    expect(peak.label).toBe("peak 2× off-peak (1× std)")
    expect(peak.multiplier).toBe(2)
    expect(peak.nextChangeInMinutes).toBe(240)
    expect(peak.nextPhase).toBe("off-peak")
    const off = peakStatus(monday(3, 0))
    expect(off.label).toBe("off-peak (0.5× std)")
    expect(off.multiplier).toBe(1)
    expect(off.nextChangeInMinutes).toBe(180)
    expect(off.nextPhase).toBe("peak")
  })

  test("near-peak warning window defaults to 30 minutes and is configurable", () => {
    // 13:30 SGT = 05:30 UTC (30 minutes before 14:00 SGT)
    const at30 = peakStatus(monday(5, 30))
    expect(at30.phase).toBe("near-peak")
    expect(at30.nearPeak).toBe(true)
    expect(at30.label).toBe("peak in 30m (2×)")
    expect(at30.advice).toContain("Peak starts in 30m")
    const at31 = peakStatus(monday(5, 29))
    expect(at31.phase).toBe("off-peak")
    expect(at31.nearPeak).toBe(false)
    const custom = peakStatus(monday(5, 40), { ...DEFAULT_ZAI_PEAK_SCHEDULE, nearPeakMinutes: 15 })
    expect(custom.phase).toBe("off-peak")
    const customNear = peakStatus(monday(5, 50), { ...DEFAULT_ZAI_PEAK_SCHEDULE, nearPeakMinutes: 15 })
    expect(customNear.phase).toBe("near-peak")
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

describe("compact indicator window", () => {
  const windowOf = (id: string, kind: UsageWindow["kind"], usedPercent: number): UsageWindow => ({
    id,
    label: id,
    kind,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetAt: null,
    used: null,
    quota: null,
    remaining: null,
  })

  test("tightestWindow picks the coding window with the least headroom", () => {
    const five = windowOf("5h", "coding", 61)
    const weekly = windowOf("weekly", "coding", 84)
    const mcp = windowOf("mcp", "mcp", 12)
    expect(tightestWindow([five, weekly, mcp])).toBe(weekly)
  })

  test("tightestWindow prefers a coding window over a fuller MCP allowance", () => {
    const five = windowOf("5h", "coding", 20)
    const mcp = windowOf("mcp", "mcp", 97)
    expect(tightestWindow([five, mcp])).toBe(five)
  })

  test("tightestWindow falls back to the fullest window of any kind", () => {
    const mcp = windowOf("mcp", "mcp", 40)
    const monthly = windowOf("monthly", "other", 55)
    expect(tightestWindow([monthly, mcp])).toBe(monthly)
    expect(tightestWindow([mcp])).toBe(mcp)
  })

  test("tightestWindow keeps the first of equals and leaves the list as it was", () => {
    const five = windowOf("5h", "coding", 50)
    const weekly = windowOf("weekly", "coding", 50)
    const windows = [weekly, five]
    expect(tightestWindow(windows)).toBe(weekly)
    expect(windows).toEqual([weekly, five])
  })

  test("tightestWindow answers undefined without windows", () => {
    expect(tightestWindow([])).toBeUndefined()
  })
})

describe("widget provider gate", () => {
  test("matchesWidgetProvider accepts the default provider IDs, any case", () => {
    expect(DEFAULT_PROVIDER_IDS).toEqual(["zai-coding-plan", "zhipuai-coding-plan"])
    expect(matchesWidgetProvider("zai-coding-plan", DEFAULT_PROVIDER_IDS)).toBe(true)
    expect(matchesWidgetProvider("ZhipuAI-Coding-Plan", DEFAULT_PROVIDER_IDS)).toBe(true)
  })

  test("matchesWidgetProvider accepts IDs that name the plan family", () => {
    expect(matchesWidgetProvider("my-zai-coding-plan-eu", DEFAULT_PROVIDER_IDS)).toBe(true)
    expect(matchesWidgetProvider("zhipu", DEFAULT_PROVIDER_IDS)).toBe(true)
    expect(matchesWidgetProvider("ZAI-CODING", [])).toBe(true)
  })

  test("matchesWidgetProvider accepts a configured ID by exact match only", () => {
    expect(matchesWidgetProvider("acme-quota", ["Acme-Quota"])).toBe(true)
    expect(matchesWidgetProvider("acme-quota-eu", ["acme-quota"])).toBe(false)
  })

  test("widgetProviderIDs trims, lowercases and falls back to the defaults", () => {
    expect(widgetProviderIDs(undefined)).toEqual(DEFAULT_PROVIDER_IDS)
    expect(widgetProviderIDs([])).toEqual(DEFAULT_PROVIDER_IDS)
    expect(widgetProviderIDs([" Zai-Coding-Plan ", "", 3, null])).toEqual(["zai-coding-plan"])
  })

  test("matchesWidgetProvider rejects other providers and no selection", () => {
    // "coding-plan" alone is the warning targets' rule (D8), not the widget's.
    for (const providerID of ["anthropic", "opencode", "acme-coding-plan", "", null, undefined]) {
      expect(matchesWidgetProvider(providerID, DEFAULT_PROVIDER_IDS)).toBe(false)
    }
  })
})

describe("reset watch", () => {
  /** 2026-12-09 10:00 UTC; the snapshot under test was fetched a minute earlier. */
  const NOW = Date.UTC(2026, 11, 9, 10, 0, 0)
  const FETCHED = NOW - 60_000
  const windowOf = (id: string, resetAt: number | null): UsageWindow => ({
    id,
    label: id,
    kind: "coding",
    usedPercent: 86,
    remainingPercent: 14,
    resetAt,
    used: null,
    quota: null,
    remaining: null,
  })

  test("pendingReset names the earliest reset the fetch has not seen", () => {
    const five = windowOf("5h", NOW + 3_600_000)
    const weekly = windowOf("weekly", NOW + 2 * 86_400_000)
    expect(pendingReset([weekly, five], FETCHED, NOW)).toEqual({ window: five, delayMs: 3_600_000 + RESET_SETTLE_MS })
  })

  test("pendingReset waits past the reset for the API to roll over", () => {
    const justPassed = windowOf("5h", NOW - 1_000)
    expect(pendingReset([justPassed], FETCHED, NOW)?.delayMs).toBe(RESET_SETTLE_MS - 1_000)
    const passed = windowOf("5h", NOW - 10_000)
    expect(pendingReset([passed], FETCHED, NOW)?.delayMs).toBe(0)
  })

  test("pendingReset ignores a reset the fetch already reflects, and a window without one", () => {
    const settled = windowOf("5h", FETCHED - 1)
    const open = windowOf("mcp", null)
    expect(pendingReset([settled, open], FETCHED, NOW)).toBeUndefined()
  })

  test("pendingReset answers undefined without windows", () => {
    expect(pendingReset([], FETCHED, NOW)).toBeUndefined()
  })
})

describe("agent tool text", () => {
  const NOW = Date.UTC(2026, 11, 9, 10, 0, 0)
  const windowOf = (overrides: Partial<UsageWindow> = {}): UsageWindow => ({
    id: "5h",
    label: "5h",
    kind: "coding",
    usedPercent: 86,
    remainingPercent: 14,
    resetAt: NOW + 2 * 3_600_000,
    used: null,
    quota: null,
    remaining: null,
    ...overrides,
  })

  test("lists every window with used, left, absolute units and reset", () => {
    const text = usageToolText(
      {
        ok: true,
        level: "max",
        windows: [
          windowOf(),
          windowOf({ id: "mcp", label: "MCP", kind: "mcp", usedPercent: 25, remainingPercent: 75, quota: 4000, remaining: 3000 }),
        ],
        fetchedAt: NOW - 120_000,
        source: "api.z.ai",
      },
      NOW,
    )
    expect(text).toContain("max plan")
    expect(text).toContain("2m ago")
    expect(text).toContain(peakWindowLabel(peakStatus(NOW)))
    expect(text).toContain("5h: 86% used, 14% left")
    expect(text).toContain("resets ")
    expect(text).toContain("MCP: 25% used, 75% left (3000 of 4000 left)")
  })

  test("a window without a reset time says so", () => {
    const text = usageToolText({ ok: true, level: "", windows: [windowOf({ resetAt: null })], fetchedAt: NOW }, NOW)
    expect(text).toContain("no reset time reported")
  })

  test("an empty window list still answers", () => {
    const text = usageToolText({ ok: true, level: "", windows: [], fetchedAt: NOW }, NOW)
    expect(text).toContain("No quota windows were reported.")
  })

  test("an error snapshot names the failure instead of numbers", () => {
    const text = usageToolText(errorSnapshot("HTTP 401", NOW, "api.z.ai"), NOW)
    expect(text).toContain("Z.AI usage unavailable from api.z.ai: HTTP 401")
  })
})
