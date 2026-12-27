import { describe, expect, test } from "bun:test"
import type { HubSnapshot, UsageWindow } from "../rpc.js"
import {
  DAY_MS,
  HOUR_MS,
  MAX_HISTORY_POINTS,
  appendHistory,
  bindingWindows,
  clampPercent,
  compareSubscriptions,
  decorateSubscription,
  elapsedPercent,
  estimateHistoricalRate,
  estimateRecentRate,
  estimateSustainableRate,
  formatRate,
  hasRequiredWindows,
  headroomOf,
  hubRows,
  hubSummaryText,
  hubToolText,
  isShortWindow,
  isWeeklyWindow,
  missingRequiredWindowIDs,
  paceMarker,
  paceOf,
  projectExhaustion,
  ringGlyph,
  ringWindows,
  unavailableSubscription,
  windowStart,
  type HistoryPoint,
  type RawSubscription,
} from "../hub.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET_5H = NOW + 3 * HOUR_MS
const RESET_WEEKLY = NOW + 4 * DAY_MS
const RESET_MONTHLY = NOW + 12 * DAY_MS

function window(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "5h",
    label: "5h",
    kind: "coding",
    usedPercent: 50,
    remainingPercent: 50,
    resetAt: RESET_5H,
    used: null,
    quota: null,
    remaining: null,
    ...overrides,
  }
}

function sub(overrides: Partial<RawSubscription> = {}): RawSubscription {
  return {
    id: "zai",
    name: "Z.AI Coding Plan",
    status: "ok",
    level: "max",
    windows: [
      window(),
      window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET_WEEKLY }),
    ],
    fetchedAt: NOW,
    source: "api.z.ai",
    stale: false,
    integration: "Z.AI monitor quota API",
    ...overrides,
  }
}

function point(overrides: Partial<HistoryPoint> = {}): HistoryPoint {
  return { at: NOW, subscriptionID: "zai", windowID: "5h", usedPercent: 50, resetAt: RESET_5H, limited: false, ...overrides }
}

describe("hub window time and pace", () => {
  test("derives window starts from resetAt", () => {
    expect(windowStart("5h", RESET_5H)).toBe(RESET_5H - 5 * HOUR_MS)
    expect(windowStart("rolling", RESET_5H)).toBe(RESET_5H - 5 * HOUR_MS)
    expect(windowStart("weekly", RESET_WEEKLY)).toBe(RESET_WEEKLY - 7 * DAY_MS)
    expect(windowStart("monthly", Date.UTC(2026, 11, 31, 12))).toBe(Date.UTC(2026, 10, 30, 12))
    expect(windowStart("5h", null)).toBeNull()
  })

  test("elapsed percent and pace compare used against elapsed", () => {
    expect(elapsedPercent("5h", RESET_5H, NOW)).toBe(40)
    expect(elapsedPercent("5h", null, NOW)).toBeNull()
    expect(paceOf(60, 40, false)).toBe("ahead")
    expect(paceOf(40, 40, false)).toBe("even")
    expect(paceOf(10, 40, false)).toBe("under")
    expect(paceOf(0, 40, false)).toBe("idle")
    expect(paceOf(90, 40, true)).toBe("limited")
    expect(paceOf(50, null, false)).toBe("unknown")
    expect(isShortWindow("rolling")).toBe(true)
    expect(isWeeklyWindow("weekly")).toBe(true)
    expect(clampPercent(150)).toBe(100)
  })
})

describe("bounded local history and rates", () => {
  test("deduplicates identical samples and caps history", () => {
    const first = appendHistory([], [point()], NOW)
    expect(appendHistory(first, [point()], NOW + 10_000)).toHaveLength(1)
    const many = Array.from({ length: MAX_HISTORY_POINTS + 25 }, (_, index) =>
      point({ at: NOW + index * 1000, usedPercent: index % 100 }),
    )
    const bounded = appendHistory([], many, NOW + many.length * 1000)
    expect(bounded.length).toBe(MAX_HISTORY_POINTS)
    expect(bounded[0].at).toBeGreaterThan(NOW)
  })

  test("recent rate measures same-cycle burn and guards resets", () => {
    const base = sub()
    const history = [
      point({ at: NOW - 60 * 60_000, usedPercent: 10 }),
      point({ at: NOW - 30 * 60_000, usedPercent: 25 }),
      point({ at: NOW, usedPercent: 40 }),
    ]
    const estimate = estimateRecentRate(history, base, base.windows[0], NOW)
    expect(estimate.ratePerHour).toBeCloseTo(30, 1)
    expect(estimate.confidence).toBe("medium")
    expect(estimate.rollingUncertainty).toBe(true) // short window

    const resetHistory = [
      point({ at: NOW - 60 * 60_000, usedPercent: 90, resetAt: RESET_5H - 5 * HOUR_MS }),
      point({ at: NOW, usedPercent: 10, resetAt: RESET_5H }),
    ]
    expect(estimateRecentRate(resetHistory, base, base.windows[0], NOW).ratePerHour).toBeNull()
  })

  test("sustainable is remaining/hours-to-reset; historical average stays separate", () => {
    // Asymmetric case A: ZAI weekly at 93% used with 96h left.
    // Historical average ~1.38%/h, but sustainable pace is only 0.073%/h.
    const sustainable = estimateSustainableRate("weekly", 93, RESET_WEEKLY, NOW)
    const historical = estimateHistoricalRate("weekly", 40, 93, RESET_WEEKLY)
    expect(sustainable.ratePerHour).toBeCloseTo(7 / 96, 4)
    expect(historical.ratePerHour).toBeCloseTo(93 / 67.2, 4)
    expect(formatRate(sustainable.ratePerHour)).toBe("0.073%/h")
    expect(formatRate(historical.ratePerHour)).toBe("1.38%/h")
    expect(formatRate(12.34)).toBe("12.3%/h")
    expect(formatRate(0.001)).toBe("<0.01%/h")

    // Asymmetric case B: 7% used with 90% elapsed (0.5h left on a 5h window).
    // Historical average is low, sustainable requirement is very high.
    const resetSoon = NOW + 0.5 * HOUR_MS
    expect(estimateHistoricalRate("5h", 90, 7, resetSoon).ratePerHour).toBeCloseTo(7 / 4.5, 3)
    expect(estimateSustainableRate("5h", 7, resetSoon, NOW).ratePerHour).toBeCloseTo(186, 1)

    // Unknown or expired reset yields null sustainable rate.
    expect(estimateSustainableRate("weekly", 93, null, NOW).ratePerHour).toBeNull()
    expect(estimateSustainableRate("weekly", 93, NOW - 1000, NOW).ratePerHour).toBeNull()

    // Forecast blends recent + historical average, never the sustainable rate.
    const recent = { ratePerHour: 60, confidence: "medium" as const, spanMs: HOUR_MS, rollingUncertainty: false }
    const high = projectExhaustion(window({ usedPercent: 80 }), 60, recent, historical, NOW)
    expect(high.at).not.toBeNull()
    expect(high.confidence).toBe("medium")
    expect(high.rollingUncertainty).toBe(true)

    const early = projectExhaustion(window({ usedPercent: 5 }), 3, recent, historical, NOW)
    expect(early.at).toBeNull()
    expect(early.note).toContain("guarded")
    const limited = projectExhaustion(window({ usedPercent: 80, limited: true }), 80, recent, historical, NOW)
    expect(limited.at).toBeNull()
  })})

describe("subscription decoration and comparison", () => {
  test("ZAI monthly and MCP are display only; Go monthly is not", () => {
    const zai = decorateSubscription(
      sub({
        windows: [
          window({ id: "5h", usedPercent: 60, remainingPercent: 40 }),
          window({ id: "weekly", label: "Weekly", usedPercent: 30, remainingPercent: 70, resetAt: RESET_WEEKLY }),
          window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 95, remainingPercent: 5, resetAt: RESET_MONTHLY }),
          window({ id: "mcp", label: "MCP", kind: "mcp", usedPercent: 99, remainingPercent: 1, resetAt: RESET_WEEKLY }),
        ],
      }),
      [],
      NOW,
    )
    expect(zai.windows.find((w) => w.id === "monthly")?.displayOnly).toBe(true)
    expect(zai.windows.find((w) => w.id === "mcp")?.displayOnly).toBe(true)
    expect(bindingWindows(zai.windows).map((w) => w.id)).toEqual(["5h", "weekly"])
    expect(headroomOf(zai)).toBe(40)
    const { outer, inner } = ringWindows(zai.windows)
    expect(outer?.id).toBe("weekly")
    expect(inner?.id).toBe("5h")

    const go = decorateSubscription(
      sub({
        id: "go",
        name: "OpenCode Go",
        windows: [
          window({ id: "rolling", label: "5h", usedPercent: 10, remainingPercent: 90, resetAt: RESET_5H }),
          window({ id: "weekly", label: "Weekly", usedPercent: 40, remainingPercent: 60, resetAt: RESET_WEEKLY }),
          window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 88, remainingPercent: 12, resetAt: RESET_MONTHLY }),
        ],
      }),
      [],
      NOW,
    )
    expect(go.windows.find((w) => w.id === "monthly")?.displayOnly).toBe(false)
    expect(bindingWindows(go.windows).map((w) => w.id)).toEqual(["rolling", "weekly"])
  })

  test("unavailable subscriptions sort last and are never healthy", () => {
    const ok = decorateSubscription(sub(), [], NOW)
    const gpt = unavailableSubscription("gpt", "ChatGPT / Codex", "HTTP 401", "support", NOW)
    const snapshot: HubSnapshot = { ok: true, subscriptions: [gpt, ok], fetchedAt: NOW }
    expect(headroomOf(gpt)).toBeNull()
    expect(compareSubscriptions(snapshot, NOW).map((row) => row.id)).toEqual(["zai", "gpt"])
    expect(hubToolText(snapshot, NOW)).toContain("no fresh reading")
  })

  test("dashboard rows show two rings, names and pace markers", () => {
    const ok = decorateSubscription(
      sub({ windows: [window({ usedPercent: 70, remainingPercent: 30 }), window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET_WEEKLY })] }),
      [],
      NOW,
    )
    const gpt = unavailableSubscription("gpt", "ChatGPT / Codex", "HTTP 401", "support", NOW)
    const snapshot: HubSnapshot = { ok: true, subscriptions: [ok, gpt], fetchedAt: NOW }
    const rows = hubRows(snapshot, NOW)
    expect(rows[0].rings).toBe(`${ringGlyph(80)}${ringGlyph(30)}${paceMarker("ahead")}`)
    expect(rows[0].name).toBe("Z.AI Coding Plan")
    expect(rows[1].rings).toBe("○○?")
    expect(rows[1].detail).toContain("never assume healthy")
    expect(hubSummaryText(snapshot, NOW)).toContain("Weekly: 20% used / 80% left")
    expect(hubRows(snapshot, NOW)[0].detail).toContain("resets 2026-12-30T12:00:00.000Z")
  })
})

describe("regression: required windows, limited, stale and detailed tool text", () => {
  test("missing required windows or reset times never count healthy", () => {
    const partial = decorateSubscription(
      sub({ windows: [window({ limited: true, usedPercent: 100, remainingPercent: 0 })] }),
      [],
      NOW,
    )
    expect(hasRequiredWindows(partial)).toBe(false)
    expect(headroomOf(partial)).toBeNull()
    const noReset = decorateSubscription(
      sub({
        windows: [
          window({ resetAt: null }),
          window({ id: "weekly", label: "Weekly", usedPercent: 10, remainingPercent: 90, resetAt: RESET_WEEKLY }),
        ],
      }),
      [],
      NOW,
    )
    expect(hasRequiredWindows(noReset)).toBe(false)
    expect(headroomOf(noReset)).toBeNull()

    const goNoMonthly = decorateSubscription(
      sub({
        id: "go", name: "OpenCode Go",
        windows: [
          window({ id: "rolling", label: "5h", usedPercent: 5, remainingPercent: 95 }),
          window({ id: "weekly", label: "Weekly", usedPercent: 5, remainingPercent: 95, resetAt: RESET_WEEKLY }),
        ],
      }),
      [],
      NOW,
    )
    expect(hasRequiredWindows(goNoMonthly)).toBe(false)
    expect(headroomOf(goNoMonthly)).toBeNull()

    const limited = decorateSubscription(sub({ windows: [window({ limited: true, usedPercent: 5, remainingPercent: 95 }), window({ id: "weekly", label: "Weekly", usedPercent: 5, remainingPercent: 95, resetAt: RESET_WEEKLY })] }), [], NOW)
    expect(headroomOf(limited)).toBe(0)
  })

  test("stale readings have unknown headroom, sort last and carry a stale note", () => {
    const healthy = decorateSubscription(sub(), [], NOW)
    const stale = { ...decorateSubscription(sub({ id: "go", name: "OpenCode Go" }), [], NOW), stale: true }
    const snapshot: HubSnapshot = { ok: true, subscriptions: [stale, healthy], fetchedAt: NOW }
    const rows = compareSubscriptions(snapshot, NOW)
    expect(rows.map((row) => row.id)).toEqual(["zai", "go"])
    expect(rows[1].headroom).toBeNull()
    expect(rows[1].stale).toBe(true)
    expect(rows[1].note).toContain("stale")
    expect(hubToolText(snapshot, NOW)).toContain("stale reading (not current)")
  })

  test("tool text and hover details include ISO resets, limited flags, rates and age", () => {
    const history: HistoryPoint[] = [
      point({ at: NOW - 30 * 60_000, usedPercent: 30 }),
      point({ at: NOW, usedPercent: 50 }),
    ]
    const healthy = decorateSubscription(
      sub({ windows: [window({ usedPercent: 50, limited: true }), window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET_WEEKLY })] }),
      history,
      NOW,
    )
    const snapshot: HubSnapshot = { ok: true, subscriptions: [healthy], fetchedAt: NOW }
    const text = hubToolText(snapshot, NOW)
    expect(text).toContain("reading just now")
    expect(text).toContain("LIMITED")
    expect(text).toContain("resets 2026-12-26T15:00:00.000Z")
    expect(text).toContain("recent 40.0%/h")
    expect(text).toContain("sustainable")
    const detail = hubRows(snapshot, NOW)[0].detail
    expect(detail.split("\n").length).toBeGreaterThan(2)
    expect(detail).toContain("LIMITED")
    expect(detail).toContain("resets 2026-12-30T12:00:00.000Z")
  })
})

describe("weekly-only ChatGPT/Codex applicability", () => {
  const basis =
    'Official codex app-server reports planType "prolite" and only the Weekly window; 5h is not applicable to this account/quota (not exhausted or 0% remaining). Some weekly-only ChatGPT/Codex plans, such as some Pro quotas, may have no 5h limit; this establishes only this account/quota, not every Pro plan.'
  const weekly = () => window({ id: "weekly", label: "Weekly", usedPercent: 1, remainingPercent: 99, resetAt: RESET_WEEKLY })
  const confirmed = () =>
    decorateSubscription(
      sub({
        id: "gpt", name: "ChatGPT / Codex", level: "",
        windows: [weekly()],
        windowApplicability: { planType: "prolite", notApplicable: ["5h"], notReported: [], basis },
      }),
      [],
      NOW,
    )

  test("confirmed weekly-only uses the weekly window and explains 5h is not applicable, never 0% or exhausted", () => {
    const gpt = confirmed()
    expect(hasRequiredWindows(gpt)).toBe(true)
    expect(missingRequiredWindowIDs(gpt)).toEqual([])
    expect(headroomOf(gpt)).toBe(99)
    const snapshot: HubSnapshot = { ok: true, subscriptions: [gpt], fetchedAt: NOW }
    const rows = compareSubscriptions(snapshot, NOW)
    expect(rows[0].headroom).toBe(99)
    expect(rows[0].note).not.toContain("incomplete")
    const text = hubToolText(snapshot, NOW)
    expect(text).toContain("Window applicability: weekly-only (5h not applicable)")
    expect(text).toContain("not exhausted or 0% remaining")
    expect(text).toContain("Some weekly-only ChatGPT/Codex plans, such as some Pro quotas, may have no 5h limit")
    expect(text).toContain("not every Pro plan")
    expect(text).not.toContain("headroom unknown")
    expect(text).not.toMatch(/5h:\s*0%/)
    expect(hubRows(snapshot, NOW)[0].detail).toContain("Window applicability: weekly-only (5h not applicable)")
    expect(hubRows(snapshot, NOW)[0].rings.startsWith("●")).toBe(true)
  })

  test("confirmed weekly-only still requires the weekly reset and respects limited/exhausted", () => {
    const noReset = decorateSubscription(
      sub({
        id: "gpt", name: "ChatGPT / Codex", level: "",
        windows: [window({ id: "weekly", label: "Weekly", usedPercent: 1, remainingPercent: 99, resetAt: null })],
        windowApplicability: { planType: "prolite", notApplicable: ["5h"], notReported: [], basis },
      }),
      [],
      NOW,
    )
    expect(hasRequiredWindows(noReset)).toBe(false)
    expect(missingRequiredWindowIDs(noReset)).toEqual(["weekly"])
    expect(headroomOf(noReset)).toBeNull()

    const limited = decorateSubscription(
      sub({
        id: "gpt", name: "ChatGPT / Codex", level: "",
        windows: [window({ id: "weekly", label: "Weekly", usedPercent: 99, remainingPercent: 1, resetAt: RESET_WEEKLY, limited: true })],
        windowApplicability: { planType: "prolite", notApplicable: ["5h"], notReported: [], basis },
      }),
      [],
      NOW,
    )
    expect(headroomOf(limited)).toBe(0)

    const exhausted = decorateSubscription(
      sub({
        id: "gpt", name: "ChatGPT / Codex", level: "",
        windows: [window({ id: "weekly", label: "Weekly", usedPercent: 100, remainingPercent: 0, resetAt: RESET_WEEKLY })],
        windowApplicability: { planType: "prolite", notApplicable: ["5h"], notReported: [], basis },
      }),
      [],
      NOW,
    )
    expect(headroomOf(exhausted)).toBe(0)
  })

  test("ambiguous weekly-only stays incomplete and says 5h not reported, not confirmed non-applicable", () => {
    const ambiguousBasis =
      "Official codex app-server reports only the Weekly window without a sanitized planType; 5h is not reported, not confirmed non-applicable. Do not infer 5h is exhausted or 100% remaining; missing required windows keep this quota incomplete/unknown for routing."
    const gpt = decorateSubscription(
      sub({
        id: "gpt", name: "ChatGPT / Codex", level: "",
        windows: [weekly()],
        windowApplicability: { planType: null, notApplicable: [], notReported: ["5h"], basis: ambiguousBasis },
      }),
      [],
      NOW,
    )
    expect(hasRequiredWindows(gpt)).toBe(false)
    expect(missingRequiredWindowIDs(gpt)).toEqual(["5h"])
    expect(headroomOf(gpt)).toBeNull()
    const snapshot: HubSnapshot = { ok: true, subscriptions: [gpt], fetchedAt: NOW }
    const text = hubToolText(snapshot, NOW)
    expect(text).toContain("Window applicability: incomplete (5h not reported, not confirmed non-applicable)")
    expect(text).toContain("Do not infer 5h is exhausted or 100% remaining")
    expect(text).toContain("missing required windows keep this quota incomplete/unknown for routing")
    expect(text).toContain("headroom unknown: incomplete quota: missing required window (5h); 5h not reported, not confirmed non-applicable")
    expect(text).not.toMatch(/5h:\s*0%/)
    expect(hubRows(snapshot, NOW)[0].detail).toContain("partial quota: missing 5h; never assume healthy")
  })
})