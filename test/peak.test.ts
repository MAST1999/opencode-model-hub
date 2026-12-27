import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { decorateSubscription, hubToolText, type HubSnapshot } from "../hub.js"
import { hubCards, hubPillText, unavailableLines } from "../hubFormat.js"
import { formatClock, type PeakSchedule } from "../peak.js"
import {
  DEFAULT_NEAR_PEAK_MINUTES,
  effectiveRemainingPercent,
  mergePeakPartials,
  parsePeakPartial,
  peakStatusAt,
  peakSummaryForModels,
  projectExhaustionWithPeak,
  resolvePeakSchedule,
} from "../peakEval.js"
import {
  mergeRoutingLayers,
  modelCatalogText,
  parseJSONC,
  parseRestrictions,
  recommend,
  validateRoutingConfig,
  type CatalogModel,
  type RoutingConfig,
} from "../routing.js"
import { buildOpenCodePolicy, createEffectivePolicy } from "../policy.js"
import { parseModelRef } from "../routing.js"
import type { UsageWindow } from "../rpc.js"

// 2026-11-23 is a Monday. Helper: local Singapore time (UTC+8) -> epoch ms.
function sgt(month: number, day: number, hour: number, minute = 0): number {
  return Date.UTC(2026, month - 1, day, hour - 8, minute)
}
const MON = (hour: number, minute = 0) => sgt(11, 23, hour, minute)
const TUE = (hour: number, minute = 0) => sgt(11, 24, hour, minute)

const zaiCurrent: PeakSchedule = {
  timezone: "Asia/Singapore",
  days: [1, 2, 3, 4, 5],
  startMinute: 14 * 60,
  endMinute: 18 * 60,
  offPeakRate: 0.5,
  peakRate: 1,
  nearPeakMinutes: 30,
  plan: "Z.AI GLM Coding Plan credits-based (current)",
  source: "https://docs.z.ai/devpack/overview",
}

const legacy54: PeakSchedule = { ...zaiCurrent, offPeakRate: 0.67, peakRate: 2, plan: "Z.AI Legacy Plan V2" }
const legacy53: PeakSchedule = { ...zaiCurrent, offPeakRate: 1, peakRate: 3, plan: "Z.AI Legacy Plan V2" }
const legacyFlash: PeakSchedule = { ...zaiCurrent, offPeakRate: 0.2, peakRate: 0.6, plan: "Z.AI Legacy Plan V2" }

const catalog: CatalogModel[] = [
  { id: "zai-coding-plan/glm-5.4", providerID: "zai-coding-plan", modelID: "glm-5.4", variants: ["low", "high", "max"] },
  { id: "zai-coding-plan/glm-5.3", providerID: "zai-coding-plan", modelID: "glm-5.3", variants: ["low", "high", "max"] },
  { id: "openai/gpt-6.3-astra", providerID: "openai", modelID: "gpt-6.3-astra", variants: ["low", "medium", "high"] },
  { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", variants: ["none", "high"] },
  { id: "claude-agent/opus", providerID: "claude-agent", modelID: "opus", variants: ["low", "medium", "high", "xhigh", "max"] },
]

function win(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "5h", label: "5h", kind: "coding", usedPercent: 20, remainingPercent: 80,
    resetAt: MON(19), used: null, quota: null, remaining: null, ...overrides,
  }
}

function rawSub(id: string, name: string, windows: UsageWindow[]) {
  return { id, name, status: "ok" as const, level: "", windows, fetchedAt: MON(15), source: "test", stale: false, integration: "test" }
}

function snapshot(): HubSnapshot {
  const at = MON(15)
  const zai = decorateSubscription(
    {
      ...rawSub("zai", "Z.AI Coding Plan", [
        win({ id: "5h", resetAt: MON(19), usedPercent: 20, remainingPercent: 80 }),
        win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: 30, remainingPercent: 70 }),
      ]),
      peakModels: [{ model: "zai-coding-plan/glm-5.4#high", schedule: zaiCurrent }],
      fetchedAt: at,
    },
    [],
    at,
  )
  const gpt = decorateSubscription(
    {
      ...rawSub("gpt", "ChatGPT / Codex", [
        win({ id: "5h", resetAt: MON(19), usedPercent: 10, remainingPercent: 90 }),
        win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: 20, remainingPercent: 80 }),
      ]),
      fetchedAt: at,
    },
    [],
    at,
  )
  return { ok: true, subscriptions: [zai, gpt], fetchedAt: at }
}

describe("peak schedule parsing, timezones and boundaries", () => {
  test("validates partial schedules and resolves complete ones", () => {
    const good = parsePeakPartial({ timezone: "Asia/Singapore", days: [1, 2, 3, 4, 5], start: "14:00", end: "18:00", offPeakRate: 0.5, peakRate: 1 })
    expect(good.valid).toBe(true)
    expect(resolvePeakSchedule(good.partial).schedule).toEqual({
      timezone: "Asia/Singapore", days: [1, 2, 3, 4, 5], startMinute: 840, endMinute: 1080,
      offPeakRate: 0.5, peakRate: 1, nearPeakMinutes: DEFAULT_NEAR_PEAK_MINUTES,
    })
    const partial = parsePeakPartial({ start: "15:30", nearPeakMinutes: 15 })
    expect(partial.valid).toBe(true)
    const merged = mergePeakPartials(good.partial, partial.partial)
    expect(resolvePeakSchedule(merged, 30).schedule).toMatchObject({ startMinute: 930, nearPeakMinutes: 15, endMinute: 1080 })

    for (const bad of [
      { timezone: "Not/AZone" },
      { days: [] },
      { days: [0, 8] },
      { start: "25:00" },
      { end: "18:99" },
      { offPeakRate: 0 },
      { peakRate: -1 },
      { nearPeakMinutes: -1 },
      { extra: true },
    ]) {
      expect(parsePeakPartial(bad).valid, JSON.stringify(bad)).toBe(false)
    }
    expect(resolvePeakSchedule({ timezone: "Asia/Singapore", days: [1] }).errors.join(" ")).toContain("missing start, end, offPeakRate, peakRate")
    expect(resolvePeakSchedule({ ...good.partial, endMinute: 13 * 60 }).errors.join(" ")).toContain("end must be after start")
    expect(resolvePeakSchedule({ ...good.partial, peakRate: 0.5 }).errors.join(" ")).toContain("peakRate must be greater")
    expect(formatClock(840)).toBe("14:00")
  })

  test("Mon-Fri 14:00-18:00 Asia/Singapore: before, boundaries, inside, after, weekend and next-change", () => {
    const before = peakStatusAt(zaiCurrent, MON(13, 20))
    expect(before).toMatchObject({ scheduled: true, phase: "off-peak", peak: false, nearPeak: false, multiplier: 1, nextChangeAt: MON(14), nextChangeInMinutes: 40, nextPhase: "peak" })
    expect(before.label).toBe("off-peak (0.5× std)")

    const start = peakStatusAt(zaiCurrent, MON(14))
    expect(start).toMatchObject({ phase: "peak", peak: true, nearPeak: false, multiplier: 2, currentRate: 1, offPeakRate: 0.5, peakRate: 1, nextChangeAt: MON(18), nextChangeInMinutes: 240, nextPhase: "off-peak", nextMultiplier: 1 })
    expect(start.label).toBe("peak 2× off-peak (1× std)")
    expect(start.advice).toContain("Peak now until 18:00 Asia/Singapore (in 240m)")

    const inside = peakStatusAt(zaiCurrent, MON(15))
    expect(inside.phase).toBe("peak")
    expect(inside.nextChangeInMinutes).toBe(180)

    const end = peakStatusAt(zaiCurrent, MON(18))
    expect(end.phase).toBe("off-peak")
    expect(end.nextChangeAt).toBe(TUE(14))
    expect(end.nextChangeInMinutes).toBe(20 * 60)

    const fridayEnd = peakStatusAt(zaiCurrent, sgt(11, 27, 18))
    expect(fridayEnd.phase).toBe("off-peak")
    expect(fridayEnd.nextChangeAt).toBe(sgt(11, 30, 14))
    expect(fridayEnd.nextChangeInMinutes).toBe((3 * 24 - 4) * 60)

    const weekend = peakStatusAt(zaiCurrent, sgt(11, 28, 15))
    expect(weekend.phase).toBe("off-peak")
    expect(weekend.nextChangeAt).toBe(sgt(11, 30, 14))
  })

  test("near-peak default 30m, arrival boundary, override and no near warning during peak", () => {
    const at30 = peakStatusAt(zaiCurrent, MON(13, 30))
    expect(at30).toMatchObject({ phase: "near-peak", peak: false, nearPeak: true, approachingPeak: true, multiplier: 1, nextChangeInMinutes: 30, nextPhase: "peak" })
    expect(at30.label).toBe("peak in 30m (2×)")
    expect(at30.advice).toContain("Peak starts in 30m at 14:00 Asia/Singapore (2× off-peak burn)")
    const at301 = peakStatusAt(zaiCurrent, MON(13, 29))
    expect(at301.phase).toBe("off-peak")
    const at30s = peakStatusAt(zaiCurrent, MON(13, 30) - 1)
    expect(at30s.phase).toBe("off-peak")
    const tight = peakStatusAt({ ...zaiCurrent, nearPeakMinutes: 15 }, MON(13, 44))
    expect(tight.phase).toBe("off-peak")
    expect(peakStatusAt({ ...zaiCurrent, nearPeakMinutes: 15 }, MON(13, 45)).phase).toBe("near-peak")
    expect(peakStatusAt({ ...zaiCurrent, nearPeakMinutes: 0 }, MON(13, 59)).phase).toBe("off-peak")
    expect(peakStatusAt(zaiCurrent, MON(15)).nearPeak).toBe(false)
  })

  test("handles an IANA timezone with DST (America/New_York) without a fixed offset", () => {
    const ny: PeakSchedule = { ...zaiCurrent, timezone: "America/New_York", days: [1], nearPeakMinutes: 30 }
    // Jan 5 2026 Monday: EST (UTC-5), 14:00 local = 19:00 UTC.
    // Jul 6 2026 Monday: EDT (UTC-4), 14:00 local = 18:00 UTC.
    expect(peakStatusAt(ny, Date.UTC(2026, 0, 5, 18, 59)).phase).toBe("near-peak")
    expect(peakStatusAt(ny, Date.UTC(2026, 0, 5, 19, 0)).phase).toBe("peak")
    expect(peakStatusAt(ny, Date.UTC(2026, 6, 6, 18, 0)).phase).toBe("peak")
    expect(peakStatusAt(ny, Date.UTC(2026, 6, 6, 21, 59)).nextChangeInMinutes).toBe(1)
    expect(peakStatusAt(ny, Date.UTC(2026, 6, 6, 22, 0)).phase).toBe("off-peak")
  })

  test("per-model and legacy multipliers are exact, not one rate for all models", () => {
    const newPeak = peakStatusAt(zaiCurrent, MON(15))
    expect(newPeak.multiplier).toBe(2)
    expect(newPeak.currentRate).toBe(1)
    expect(newPeak.offPeakRate).toBe(0.5)
    expect(newPeak.peakRate).toBe(1)

    const l54 = peakStatusAt(legacy54, MON(15))
    expect(l54.multiplier).toBeCloseTo(2 / 0.67, 10)
    expect(l54.label).toBe("peak 2.99× off-peak (2× std)")
    const l53 = peakStatusAt(legacy53, MON(15))
    expect(l53.multiplier).toBe(3)
    expect(l53.label).toBe("peak 3× off-peak (3× std)")
    const l53Off = peakStatusAt(legacy53, MON(13))
    expect(l53Off.multiplier).toBe(1)
    expect(l53Off.label).toBe("off-peak (1× std)")
    const flash = peakStatusAt(legacyFlash, MON(15))
    expect(flash.multiplier).toBeCloseTo(3, 10)

    const unknown = peakStatusAt(undefined, MON(15))
    expect(unknown).toMatchObject({ scheduled: false, phase: "unknown", peak: false, nearPeak: false, multiplier: null })
    expect(unknown.label).toBe("no confirmed peak schedule")
    expect(unknown.advice).toContain("do not assume off-peak")
    expect(peakStatusAt(false, MON(15)).phase).toBe("unknown")
  })
})

describe("routing config peak inheritance and per-model overrides", () => {
  const providerSchedule = {
    timezone: "Asia/Singapore",
    days: [1, 2, 3, 4, 5],
    start: "14:00",
    end: "18:00",
    offPeakRate: 0.5,
    peakRate: 1,
    source: "https://docs.z.ai/devpack/overview",
    plan: "Z.AI GLM Coding Plan credits-based (current)",
  }

  test("provider defaults inherit, local overrides merge field-by-field, model false disables", () => {
    const merged = mergeRoutingLayers(
      [
        {
          path: "global.jsonc",
          required: true,
          raw: {
            version: 1,
            peak: { nearPeakMinutes: 30, providers: { "zai-coding-plan": providerSchedule } },
            models: {
              "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"], variants: ["high"] },
              "zai-coding-plan/glm-5.4#max": { providerSubscriptions: ["zai"], variants: ["max"] },
              "openai/gpt-6.3-astra#medium": { providerSubscriptions: ["gpt"], variants: ["medium"] },
            },
            groups: {},
            agents: {},
          },
        },
        {
          path: "local.jsonc",
          raw: {
            version: 1,
            peak: { nearPeakMinutes: 15, providers: { "zai-coding-plan": { source: "local-override", note: "local note" } } },
            models: {
              "zai-coding-plan/glm-5.4#high": { peak: { offPeakRate: 0.67, peakRate: 2, plan: "Legacy Plan V2" } },
              "zai-coding-plan/glm-5.4#max": { peak: false },
            },
          },
        },
      ],
      catalog,
    )
    expect(merged.errors).toEqual([])
    const config = merged.config as RoutingConfig
    expect(config.peak.nearPeakMinutes).toBe(15)
    expect(config.peak.providers["zai-coding-plan"]).toMatchObject({ timezone: "Asia/Singapore", startMinute: 840, endMinute: 1080, offPeakRate: 0.5, peakRate: 1, nearPeakMinutes: 15, source: "local-override" })
    // The final top-level nearPeakMinutes (15) is the default for provider/model schedules.
    expect(config.models["zai-coding-plan/glm-5.4#high"].peak).toMatchObject({ offPeakRate: 0.67, peakRate: 2, nearPeakMinutes: 15, plan: "Legacy Plan V2", source: "local-override" })
    expect(config.models["zai-coding-plan/glm-5.4#max"].peak).toBe(false)
    expect(config.models["openai/gpt-6.3-astra#medium"].peak).toBeUndefined()

    // Different models can have different schedules; mixed summary never collapses them.
    const summary = peakSummaryForModels(
      [
        { model: "zai-coding-plan/glm-5.4#high", schedule: legacy53 },
        { model: "zai-coding-plan/glm-5.4#max", schedule: zaiCurrent },
        { model: "openai/gpt-6.3-astra#medium", schedule: undefined },
      ],
      MON(15),
    )
    expect(summary.status).toBe("mixed")
    expect(summary.scheduled).toBe(true)
    expect(summary.models.map((m) => [m.model, m.phase, m.multiplier])).toEqual([
      ["zai-coding-plan/glm-5.4#high", "peak", 3],
      ["zai-coding-plan/glm-5.4#max", "peak", 2],
      ["openai/gpt-6.3-astra#medium", "unknown", null],
    ])
    const allUnknown = peakSummaryForModels([{ model: "openai/gpt-6.3-astra#medium", schedule: undefined }], MON(15))
    expect(allUnknown.status).toBe("unknown")
    expect(allUnknown.scheduled).toBe(false)
  })

  test("invalid peak config is rejected; provider defaults apply to models without overrides", () => {
    const bad = validateRoutingConfig(
      {
        version: 1,
        peak: { nearPeakMinutes: 10, providers: { "zai-coding-plan": { timezone: "UTC" } } },
        models: { "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"] } },
        groups: {},
        agents: {},
      },
      catalog,
    )
    expect(bad.valid).toBe(false)
    expect(bad.errors.join(" ")).toContain("incomplete peak schedule")

    const good = validateRoutingConfig(
      {
        version: 1,
        peak: { nearPeakMinutes: 10, providers: { "zai-coding-plan": providerSchedule } },
        models: { "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"] } },
        groups: {},
        agents: {},
      },
      catalog,
    )
    expect(good.errors).toEqual([])
    expect(good.config!.models["zai-coding-plan/glm-5.4#high"].peak).toMatchObject({ timezone: "Asia/Singapore", nearPeakMinutes: 10 })
  })
})

describe("effective capacity and peak-adjusted forecasts", () => {
  test("effectiveRemainingPercent discounts only forward capacity and unknown stays null", () => {
    const peak = peakStatusAt(zaiCurrent, MON(15))
    const off = peakStatusAt(zaiCurrent, MON(13))
    const unknown = peakStatusAt(undefined, MON(15))
    expect(effectiveRemainingPercent(60, peak)).toBe(30)
    expect(effectiveRemainingPercent(60, off)).toBe(60)
    expect(effectiveRemainingPercent(60, unknown)).toBeNull()
    expect(effectiveRemainingPercent(60, undefined)).toBeNull()
  })

  test("piecewise forecast scales future rate at peak boundaries without changing observed rate semantics", () => {
    const reset = TUE(13)
    // 13:00 off-peak, 5%/h observed. 13-14 uses 5 -> 15 left. 14-18 peak doubles rate
    // to 10%/h -> 1.5h -> exhaust 15:30 (baseline at 5%/h would be 17:00).
    const before = projectExhaustionWithPeak({ remainingPercent: 20, resetAt: reset }, 5, zaiCurrent, MON(13))
    expect(before.at).toBe(MON(15, 30))
    expect(before.basis).toBe("peak-adjusted")

    // 17:00 peak, 10%/h observed (5%/h equivalent demand). 17-18 uses 10 -> 5 left;
    // at 18:00 rate halves to 5%/h -> 1h -> exhaust 19:00.
    const during = projectExhaustionWithPeak({ remainingPercent: 15, resetAt: TUE(13) }, 10, zaiCurrent, MON(17))
    expect(during.at).toBe(MON(19))

    // 13:45 near-peak, 5%/h observed: 0.25h off-peak uses 1.25 -> 18.75 left;
    // peak 10%/h -> 1.875h -> 15:52:30.
    const near = projectExhaustionWithPeak({ remainingPercent: 20, resetAt: reset }, 5, zaiCurrent, MON(13, 45))
    expect(near.at).toBe(MON(15, 52) + 30_000)

    // Reset comes before exhaustion in the peak schedule.
    const earlyReset = projectExhaustionWithPeak({ remainingPercent: 20, resetAt: MON(14, 30) }, 5, zaiCurrent, MON(13))
    expect(earlyReset.at).toBeNull()

    expect(projectExhaustionWithPeak({ remainingPercent: 20, resetAt: reset }, 5, undefined, MON(13))).toMatchObject({ at: null, basis: "unknown" })
    expect(projectExhaustionWithPeak({ remainingPercent: 20, resetAt: reset }, 0, zaiCurrent, MON(13)).at).toBeNull()
    expect(projectExhaustionWithPeak({ remainingPercent: 20, resetAt: reset }, 5, legacy53, MON(13)).at).not.toBeNull()
  })

  test("decorateWindow keeps metered usage unchanged, adds effective capacity and peak-adjusted projection", () => {
    const now = MON(16)
    const resetAt = MON(19)
    const base = {
      ...rawSub("zai", "Z.AI Coding Plan", [win({ id: "5h", resetAt, usedPercent: 50, remainingPercent: 50 })]),
      fetchedAt: now,
    }
    const history = [
      { at: MON(15, 30), subscriptionID: "zai", windowID: "5h", usedPercent: 40, resetAt, limited: false },
      { at: now, subscriptionID: "zai", windowID: "5h", usedPercent: 50, resetAt, limited: false },
    ]
    const plain = decorateSubscription(base, history, now)
    const withPeak = decorateSubscription(
      { ...base, peakModels: [{ model: "zai-coding-plan/glm-5.4#high", schedule: zaiCurrent }] },
      history,
      now,
    )
    expect(plain.peak?.status).toBe("unknown")
    expect(plain.windows[0].effectiveRemainingPercent).toBeNull()
    expect(plain.windows[0].peakAdjustedProjectedExhaustAt).toBeNull()
    expect(withPeak.peak?.status).toBe("peak")
    const w = withPeak.windows[0]
    expect(w.usedPercent).toBe(50)
    expect(w.remainingPercent).toBe(50)
    expect(w.effectiveRemainingPercent).toBe(25)
    expect(w.peakMultiplier).toBe(2)
    // Observed baseline projection is unchanged by the peak config.
    expect(w.projectedExhaustAt).toBe(plain.windows[0].projectedExhaustAt)
    expect(w.projectedExhaustAt).not.toBeNull()
    expect(w.peakAdjustedProjectedExhaustAt).not.toBeNull()
    expect(w.peakAdjustedProjectedExhaustAt).not.toBe(w.projectedExhaustAt)
  })
})

describe("recommendations: prefer non-peak, warn near-peak, preserve overrides and policies", () => {
  const baseRaw = {
    version: 1,
    models: {
      "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"], cost: "moderate", variants: ["low", "high", "max"], strengths: ["review", "quality"], effort: "high", peak: zaiCurrent },
      "openai/gpt-6.3-astra#medium": { providerSubscriptions: ["gpt"], cost: "premium", variants: ["low", "medium", "high"], strengths: ["review", "quality"], effort: "high" },
    },
    groups: {},
    agents: { general: { models: ["zai-coding-plan/glm-5.4#high", "openai/gpt-6.3-astra#medium"], groups: [] } },
  }

  function hub(): HubSnapshot {
    const at = MON(15)
    const sub = (id: string, name: string, used: number) =>
      decorateSubscription(
        {
          ...rawSub(id, name, [
            win({ id: "5h", resetAt: MON(19), usedPercent: used, remainingPercent: 100 - used }),
            win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: used, remainingPercent: 100 - used }),
          ]),
          fetchedAt: at,
        },
        [],
        at,
      )
    return { ok: true, subscriptions: [sub("zai", "Z.AI Coding Plan", 20), sub("gpt", "ChatGPT / Codex", 10)], fetchedAt: at }
  }

  test("peak model yields to a suitable eligible non-peak alternative; off-peak keeps order", () => {
    const config = validateRoutingConfig(baseRaw, catalog).config as RoutingConfig
    const atPeak = recommend({ agent: "general" }, config, hub(), catalog, MON(15))
    expect(atPeak.ordered.map((item) => item.model)).toEqual(["openai/gpt-6.3-astra#medium", "zai-coding-plan/glm-5.4#high"])
    const zai = atPeak.ordered.find((item) => item.model === "zai-coding-plan/glm-5.4#high")!
    expect(zai.peak).toMatchObject({ phase: "peak", peak: true, multiplier: 2, nextChangeInMinutes: 180 })
    expect(zai.effectiveHeadroom).toBe(40)
    expect(zai.reason).toContain("peak: peak 2× off-peak")
    expect(atPeak.warnings.some((w) => w.includes("Peak advisory") && w.includes("zai-coding-plan/glm-5.4#high"))).toBe(true)

    const offPeak = recommend({ agent: "general" }, config, hub(), catalog, MON(13))
    expect(offPeak.ordered.map((item) => item.model)).toEqual(["zai-coding-plan/glm-5.4#high", "openai/gpt-6.3-astra#medium"])
    expect(offPeak.ordered[0].peak).toMatchObject({ phase: "off-peak", multiplier: 1 })
    expect(offPeak.ordered[0].effectiveHeadroom).toBe(80)
    expect(offPeak.warnings.some((w) => w.includes("Peak advisory"))).toBe(false)
  })

  test("near-peak warns but does not re-rank off-peak models; explicit peak override is preserved", () => {
    const config = validateRoutingConfig(baseRaw, catalog).config as RoutingConfig
    const near = recommend({ agent: "general" }, config, hub(), catalog, MON(13, 45))
    expect(near.ordered.map((item) => item.model)).toEqual(["zai-coding-plan/glm-5.4#high", "openai/gpt-6.3-astra#medium"])
    expect(near.ordered[0].peak).toMatchObject({ phase: "near-peak", nearPeak: true, multiplier: 1, nextChangeInMinutes: 15 })
    expect(near.ordered[0].effectiveHeadroom).toBe(80)
    const advisory = near.warnings.filter((w) => w.startsWith("Peak advisory"))
    expect(advisory).toHaveLength(1)
    expect(advisory[0]).toContain("Peak starts in 15m")
    expect(advisory[0]).toContain("zai-coding-plan/glm-5.4#high")

    const explicit = recommend({ agent: "general", model: "zai-coding-plan/glm-5.4#high" }, config, hub(), catalog, MON(15))
    expect(explicit.ordered.map((item) => item.model)).toEqual(["zai-coding-plan/glm-5.4#high", "openai/gpt-6.3-astra#medium"])
    expect(explicit.ordered[0].peak?.phase).toBe("peak")
    expect(explicit.warnings.some((w) => w.includes("Peak advisory"))).toBe(true)
  })

  test("limited or exhausted peak model is blocked and never chosen over an eligible alternative", () => {
    const config = validateRoutingConfig(baseRaw, catalog).config as RoutingConfig
    const at = MON(15)
    const limitedZai = decorateSubscription(
      {
        ...rawSub("zai", "Z.AI Coding Plan", [
          win({ id: "5h", resetAt: MON(19), usedPercent: 100, remainingPercent: 0, limited: true }),
          win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: 60, remainingPercent: 40 }),
        ]),
        fetchedAt: at,
      },
      [],
      at,
    )
    const gpt = hub().subscriptions.find((sub) => sub.id === "gpt")!
    const result = recommend({ agent: "general" }, config, { ok: true, subscriptions: [limitedZai, gpt], fetchedAt: at }, catalog, at)
    expect(result.ordered.map((item) => item.model)).toEqual(["openai/gpt-6.3-astra#medium"])
    expect(result.discouraged.find((item) => item.model === "zai-coding-plan/glm-5.4#high")?.reason).toContain("limited")
  })

  test("model-specific schedules can flip which model is in peak; unknown schedules are not off-peak", () => {
    const laterPeak: PeakSchedule = { ...zaiCurrent, startMinute: 18 * 60, endMinute: 22 * 60 }
    const raw = {
      ...baseRaw,
      models: {
        ...baseRaw.models,
        "zai-coding-plan/glm-5.4#max": { providerSubscriptions: ["zai"], cost: "moderate", variants: ["low", "high", "max"], strengths: ["review", "quality"], effort: "high", peak: laterPeak },
        "opencode-go/hy4-flash#high": { providerSubscriptions: ["go"], cost: "cheap", variants: ["none", "high"], strengths: ["review"] },
      },
      agents: {
        general: { models: ["zai-coding-plan/glm-5.4#high", "zai-coding-plan/glm-5.4#max"], groups: [] },
        explore: { models: ["opencode-go/hy4-flash#high"], groups: [] },
      },
    }
    const config = validateRoutingConfig(raw, catalog).config as RoutingConfig
    const at = MON(15)
    const all = {
      ok: true,
      subscriptions: [
        ...hub().subscriptions,
        decorateSubscription(
          {
            ...rawSub("go", "OpenCode Go", [
              win({ id: "5h", resetAt: MON(19), usedPercent: 10, remainingPercent: 90 }),
              win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: 10, remainingPercent: 90 }),
              win({ id: "monthly", label: "Monthly", kind: "other", resetAt: TUE(15), usedPercent: 10, remainingPercent: 90 }),
            ]),
            fetchedAt: at,
          },
          [],
          at,
        ),
      ],
      fetchedAt: at,
    }
    const review = recommend({ agent: "general" }, config, all, catalog, at)
    expect(review.ordered.map((item) => item.model)).toEqual(["zai-coding-plan/glm-5.4#max", "zai-coding-plan/glm-5.4#high"])
    expect(review.ordered[0].peak?.phase).toBe("off-peak")
    expect(review.ordered[0].effectiveHeadroom).toBe(80)
    expect(review.ordered[1].peak?.phase).toBe("peak")
    expect(review.ordered[1].effectiveHeadroom).toBe(40)
    // Both peak models share the same schedule/advisory -> one deduped warning.
    expect(review.warnings.filter((w) => w.startsWith("Peak advisory"))).toHaveLength(1)

    const unknown = recommend({ agent: "explore" }, config, all, catalog, at)
    expect(unknown.ordered[0].model).toBe("opencode-go/hy4-flash#high")
    expect(unknown.ordered[0].peak).toMatchObject({ scheduled: false, phase: "unknown", multiplier: null })
    expect(unknown.ordered[0].reason).toContain("peak schedule unknown (not assumed off-peak)")
    expect(unknown.ordered[0].effectiveHeadroom).toBeNull()
    expect(unknown.warnings.some((w) => w.includes("Peak advisory"))).toBe(false)
  })

  test("Claude-only workspace policy gets no Z.AI peak penalty/schedule and stays eligible", () => {
    const raw = {
      version: 1,
      claudeUsage: true,
      models: {
        "claude-agent/opus#medium": { providerSubscriptions: ["claude"], quota: "unknown", cost: "premium", variants: ["medium"], strengths: ["review"], effort: "medium" },
        "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"], cost: "moderate", variants: ["high"], strengths: ["review"], peak: zaiCurrent },
      },
      groups: {},
      agents: { general: { models: ["claude-agent/opus#medium"], groups: [] } },
      restrictions: { allowProviders: ["claude-agent"] },
    }
    const config = validateRoutingConfig(raw, catalog).config as RoutingConfig
    const policy = createEffectivePolicy(buildOpenCodePolicy([]), parseRestrictions(raw.restrictions).restrictions, { claudeUsage: true })
    const at = MON(15)
    const claudeSub = decorateSubscription(
      {
        ...rawSub("claude", "Claude", [
          win({ id: "5h", resetAt: MON(19), usedPercent: 10, remainingPercent: 90 }),
          win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: 10, remainingPercent: 90 }),
        ]),
        peakModels: [{ model: "claude-agent/opus#medium", schedule: undefined }],
        fetchedAt: at,
      },
      [],
      at,
    )
    const result = recommend({ agent: "general" }, config, { ok: true, subscriptions: [claudeSub], fetchedAt: at }, catalog, at, policy)
    expect(result.ordered.map((item) => item.model)).toEqual(["claude-agent/opus#medium"])
    expect(result.ordered[0].peak?.phase).toBe("unknown")
    expect(result.ordered[0].effectiveHeadroom).toBeNull()
    expect(policy.model("zai-coding-plan/glm-5.4#high").allowed).toBe(false)
    expect(result.ordered.some((item) => item.model.startsWith("zai-coding-plan/"))).toBe(false)
    expect(result.warnings.some((w) => w.includes("Peak advisory"))).toBe(false)
    expect(modelCatalogText(config, { ok: true, subscriptions: [claudeSub], fetchedAt: at }, catalog, at, undefined, policy)).toContain("peak no confirmed peak schedule")
  })
})

describe("snapshot text/JSON and compact UI peak status", () => {
  test("usage_snapshot text and JSON surface peak, multiplier, next change, advice and effective capacity", () => {
    const snap = snapshot()
    const text = hubToolText(snap, MON(15))
    expect(text).toContain("Peak: peak 2× off-peak (1× std)")
    expect(text).toContain("next change in 180m")
    expect(text).toContain("2× off-peak burn")
    expect(text).toContain("Prefer an eligible non-peak model")
    expect(text).toContain("effective 40% off-peak-equivalent at 2× burn")
    const zai = snap.subscriptions[0]
    expect(zai.peak?.models.map((m) => m.model)).toEqual(["zai-coding-plan/glm-5.4#high"])
    expect(zai.peak?.nextChangeAt).toBe(MON(18))
    const json = JSON.parse(JSON.stringify(snap)) as HubSnapshot
    expect(json.subscriptions[0].peak?.status).toBe("peak")
    expect(json.subscriptions[0].windows[0].effectiveRemainingPercent).toBe(40)
    expect(json.subscriptions[0].windows[0].peakMultiplier).toBe(2)

    // No configured schedule: explicitly unknown, never called off-peak.
    const gpt = snap.subscriptions[1]
    expect(gpt.peak).toMatchObject({ scheduled: false, status: "unknown", multiplier: null })
    expect(gpt.peak?.label).toBe("no confirmed peak schedule")
    const unknownText = hubToolText(snap, MON(15))
    expect(unknownText).toContain("no confirmed peak schedule")
    expect(unknownText).toContain("do not assume off-peak")
    expect(gpt.windows[0].effectiveRemainingPercent).toBeNull()
  })

  test("near-peak and mixed model schedules appear in text and UI; unknown is unlabelled", () => {
    const nearAt = MON(13, 45)
    const nearSub = decorateSubscription(
      {
        ...rawSub("zai", "Z.AI Coding Plan", [
          win({ id: "5h", resetAt: MON(19), usedPercent: 20, remainingPercent: 80 }),
          win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: 30, remainingPercent: 70 }),
        ]),
        peakModels: [{ model: "zai-coding-plan/glm-5.4#high", schedule: zaiCurrent }],
        fetchedAt: nearAt,
      },
      [],
      nearAt,
    )
    const nearSnap: HubSnapshot = { ok: true, subscriptions: [nearSub], fetchedAt: nearAt }
    expect(nearSub.peak?.status).toBe("near-peak")
    expect(hubToolText(nearSnap, nearAt)).toContain("Peak: peak in 15m (2×)")
    expect(hubToolText(nearSnap, nearAt)).toContain("Peak starts in 15m")
    const nearCard = hubCards(nearSnap, nearAt)[0]
    expect(nearCard.peakBadge).toBe("peak soon")
    expect(nearCard.hover).toContain("Peak:")
    expect(nearCard.hover).toContain("Peak starts in 15m")
    expect(hubPillText(nearSnap, nearAt)).toBe("Z.AI 70% (peak soon)")

    const peakCard = hubCards(snapshot(), MON(15))[0]
    expect(peakCard.peakBadge).toBe("peak")
    expect(peakCard.hover).toContain("effective 40% at 2× burn")
    expect(peakCard.hover).toContain("Prefer an eligible non-peak model")
    expect(hubPillText(snapshot(), MON(15))).toBe("Z.AI 70% (peak) · GPT 80%")

    const mixedSub = decorateSubscription(
      {
        ...rawSub("zai", "Z.AI Coding Plan", [
          win({ id: "5h", resetAt: MON(19), usedPercent: 20, remainingPercent: 80 }),
          win({ id: "weekly", label: "Weekly", resetAt: TUE(15), usedPercent: 30, remainingPercent: 70 }),
        ]),
        peakModels: [
          { model: "zai-coding-plan/glm-5.4#high", schedule: zaiCurrent },
          { model: "zai-coding-plan/glm-5.4#max", schedule: { ...zaiCurrent, startMinute: 18 * 60, endMinute: 22 * 60 } },
          { model: "openai/gpt-6.3-astra#medium", schedule: undefined },
        ],
        fetchedAt: MON(15),
      },
      [],
      MON(15),
    )
    const mixedSnap: HubSnapshot = { ok: true, subscriptions: [mixedSub], fetchedAt: MON(15) }
    expect(mixedSub.peak?.status).toBe("mixed")
    const mixedText = hubToolText(mixedSnap, MON(15))
    expect(mixedText).toContain("Peak: varies by model")
    expect(mixedText).toContain("zai-coding-plan/glm-5.4#high: peak 2× off-peak")
    expect(mixedText).toContain("zai-coding-plan/glm-5.4#max: off-peak")
    expect(mixedText).toContain("openai/gpt-6.3-astra#medium: no confirmed peak schedule")
    const mixedCard = hubCards(mixedSnap, MON(15))[0]
    expect(mixedCard.peakBadge).toBe("peak varies")
    expect(mixedCard.hover).toContain("Peak: varies by model")
    // Unknown-only cards get no peak badge.
    const unknownCard = hubCards(snapshot(), MON(15)).find((card) => card.id === "gpt")!
    expect(unknownCard.peakBadge).toBe("")
    expect(unknownCard.hover).toContain("no confirmed schedule (not assumed off-peak)")
  })

  test("built Desktop entry loads in a Rune-like sandbox without globalThis or Intl.", async () => {
    const code = readFileSync(new URL("../gui/init.js", import.meta.url), "utf8")
    expect(code).not.toMatch(/\bglobalThis\b/)
    const loaded: { exports: Record<string, unknown> } = { exports: {} }
    let windowHalf: unknown
    const requireStub = (name: string) => {
      if (name === "@opencode/plugin") {
        return { defineWindow: (setup: unknown) => { windowHalf = setup; return { __opencodeBrand: "PluginHalf" } } }
      }
      if (name === "@opencode/ui") return {}
      throw new Error(`unexpected module ${name}`)
    }
    const evaluate = new Function("require", "module", "exports", "globalThis", code)
    expect(() => evaluate(requireStub, loaded, loaded.exports, undefined)).not.toThrow()
    expect((loaded.exports as any).__opencodeBrand).toBe("PluginHalf")
    expect(typeof windowHalf).toBe("function")
    // Also run the entry with the real globals to prove no load-time Intl use.
    const real: { exports: Record<string, unknown> } = { exports: {} }
    let realHalf: unknown
    const realRequire = (name: string) =>
      name === "@opencode/plugin"
        ? { defineWindow: (setup: unknown) => { realHalf = setup; return { __opencodeBrand: "PluginHalf" } } }
        : {}
    expect(() => new Function("require", "module", "exports", code)(realRequire, real, real.exports)).not.toThrow()
    expect(typeof realHalf).toBe("function")
  })

  test("shipped example carries per-model Z.AI schedules and leaves other subscriptions unknown", () => {
    const raw = parseJSONC(readFileSync(new URL("../model-routing.example.jsonc", import.meta.url), "utf8")) as any
    const checked = validateRoutingConfig(raw, catalog)
    expect(checked.errors).toEqual([])
    expect(checked.config!.peak.nearPeakMinutes).toBe(30)
    const models = checked.config!.models
    for (const ref of ["zai-coding-plan/glm-5.4#high", "zai-coding-plan/glm-5.4#max"]) {
      expect(models[ref].peak).toMatchObject({ timezone: "Asia/Singapore", offPeakRate: 0.5, peakRate: 1, nearPeakMinutes: 30 })
      expect(parseModelRef(ref)?.providerID).toBe("zai-coding-plan")
    }
    for (const ref of Object.keys(models)) {
      if (!ref.startsWith("zai-coding-plan/")) expect(models[ref].peak).toBeUndefined()
    }
    // Near-peak default is explicit and configurable in the published example.
    expect(checked.config!.models["zai-coding-plan/glm-5.4#high"].peak).not.toBe(false)
  })
})
