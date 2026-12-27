import type { HubSnapshot, HubWindow, SubscriptionSnapshot, UsageWindow, WindowApplicability } from "./rpc.js"
import { hasRequiredWindows, isShortWindow, missingRequiredWindowIDs } from "./hubDisplay.js"
export { hasRequiredWindows, isShortWindow, missingRequiredWindowIDs, requiredWindowIDs } from "./hubDisplay.js"
import { formatAge, formatClock, formatRelative, shortHash } from "./usage.js"
import {
  effectiveRemainingPercent,
  peakStatusAt,
  peakSummaryForModels,
  projectExhaustionWithPeak,
  samePeakSchedule,
  type PeakModelBinding,
  type PeakSchedule,
  type PeakStatus,
} from "./peakEval.js"
export type { HubSnapshot, HubWindow, SubscriptionSnapshot }

/**
 * Model Hub — the shared, subscription-wide quota model.
 *
 * The legacy Z.AI snapshot and warning pipeline stay intact (D2, D4, D24/D25).
 * This module adds a second, wider view over every connected subscription,
 * with pace, bounded local history and explicit unavailability. An
 * unavailable or error reading never looks like a healthy quota window.
 */

export const HOUR_MS = 3_600_000
export const DAY_MS = 24 * HOUR_MS
/** Bounded local history: enough for recent rate over a few cycles, never unbounded. */
export const MAX_HISTORY_POINTS = 400
export const MAX_HISTORY_AGE_MS = 7 * DAY_MS
/** Project only once enough of the window has actually elapsed (noise guard). */
export const MIN_ELAPSED_FOR_RATE_PERCENT = 10
export const MIN_USED_FOR_PROJECTION_PERCENT = 20
/** How far back recent-rate samples are considered. */
export const RECENT_RATE_LOOKBACK_MS = 2 * HOUR_MS
/** A sample pair must span at least this long to say anything about a rate. */
export const MIN_RATE_SPAN_MS = 5 * 60_000

export type SubscriptionID = "zai" | "go" | "gpt" | "gemini" | (string & {})
export type SubscriptionStatus = "ok" | "unavailable" | "error"
export type Pace = "ahead" | "even" | "under" | "idle" | "limited" | "unknown"
export type ProjectionConfidence = "none" | "low" | "medium" | "high"

/** One bounded history sample: percent used at one moment in one window cycle. */
export type HistoryPoint = {
  at: number
  subscriptionID: string
  windowID: string
  usedPercent: number
  resetAt: number | null
  limited: boolean
}

export type RateEstimate = {
  ratePerHour: number | null
  confidence: ProjectionConfidence
  spanMs: number
  rollingUncertainty: boolean
  note?: string
}

export type ComparisonRow = {
  id: SubscriptionID
  name: string
  status: SubscriptionStatus
  /** Label of the binding short coding window. */
  shortLabel: string
  /** Remaining percent of the binding short (5h/rolling) coding window, null when unavailable. */
  shortRemaining: number | null
  /** Remaining percent of the weekly coding window, null when absent or unavailable. */
  weeklyRemaining: number | null
  /** Remaining percent of the monthly window, null when absent or unavailable. */
  monthlyRemaining: number | null
  /** Least remaining percent of the binding coding windows, null when unavailable. */
  headroom: number | null
  pace: Pace
  projectedExhaustAt: number | null
  note: string
  stale: boolean
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

export function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** True for weekly and multi-day coding windows. */
export function isWeeklyWindow(id: string): boolean {
  return id === "weekly" || /^\d+d$/.test(id)
}

function daysInUTCMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
}

/**
 * Derived start of a window from its resetAt. Hourly and weekly windows are
 * fixed lengths back from reset; monthly starts at the same day/time of the
 * previous UTC calendar month. Null when no reset time was reported.
 */
export function windowStart(id: string, resetAt: number | null): number | null {
  if (resetAt === null || !Number.isFinite(resetAt) || resetAt <= 0) return null
  const short = /^(\d+)h$/.exec(id)
  if (short) return resetAt - Number(short[1]) * HOUR_MS
  if (id === "rolling") return resetAt - 5 * HOUR_MS
  const multiDay = /^(\d+)d$/.exec(id)
  if (multiDay) return resetAt - Number(multiDay[1]) * DAY_MS
  if (id === "weekly") return resetAt - 7 * DAY_MS
  if (id === "monthly") {
    const date = new Date(resetAt)
    const year = date.getUTCFullYear()
    const month = date.getUTCMonth() - 1
    const normalizedYear = month < 0 ? year - 1 : year
    const normalizedMonth = month < 0 ? month + 12 : month
    const day = Math.min(date.getUTCDate(), daysInUTCMonth(normalizedYear, normalizedMonth))
    return Date.UTC(normalizedYear, normalizedMonth, day, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds())
  }
  return null
}

/** How much of a window's period has elapsed, 0-100, from resetAt and now. */
export function elapsedPercent(id: string, resetAt: number | null, now: number): number | null {
  const start = windowStart(id, resetAt)
  if (start === null || resetAt === null) return null
  const length = Math.max(1, resetAt - start)
  return clampPercent(((now - start) / length) * 100)
}

/** Usage compared with elapsed time: ahead means used is >10 points over elapsed. */
export function paceOf(usedPercent: number, elapsed: number | null, limited: boolean): Pace {
  if (limited) return "limited"
  if (usedPercent < 1) return "idle"
  if (elapsed === null) return "unknown"
  const delta = usedPercent - elapsed
  if (delta > 10) return "ahead"
  if (delta < -10) return "under"
  return "even"
}

/**
 * Appends fresh points to a bounded local history. Identical consecutive
 * samples (same subscription/window/cycle/percent within a minute) are not
 * duplicated, so repeated cache reads cannot grow memory.
 */
export function appendHistory(
  history: readonly HistoryPoint[],
  points: readonly HistoryPoint[],
  now: number = Date.now(),
): HistoryPoint[] {
  const cutoff = now - MAX_HISTORY_AGE_MS
  const kept = history.filter((point) => point.at >= cutoff)
  for (const point of points) {
    if (!Number.isFinite(point.usedPercent) || !Number.isFinite(point.at)) continue
    const duplicate = kept.some(
      (existing) =>
        existing.subscriptionID === point.subscriptionID &&
        existing.windowID === point.windowID &&
        existing.resetAt === point.resetAt &&
        existing.usedPercent === point.usedPercent &&
        Math.abs(existing.at - point.at) < 60_000,
    )
    if (!duplicate) kept.push(point)
  }
  kept.sort((left, right) => left.at - right.at)
  return kept.length > MAX_HISTORY_POINTS ? kept.slice(kept.length - MAX_HISTORY_POINTS) : kept
}

/** History points for one subscription/window within the lookback, oldest first. */
export function historyForWindow(
  history: readonly HistoryPoint[],
  subscriptionID: string,
  windowID: string,
  now: number,
  lookbackMs: number = RECENT_RATE_LOOKBACK_MS,
): HistoryPoint[] {
  return history.filter(
    (point) =>
      point.subscriptionID === subscriptionID &&
      point.windowID === windowID &&
      point.at >= now - lookbackMs &&
      point.at <= now,
  )
}

/**
 * Recent burn rate from same-cycle history samples. A reset (used drops), a
 * rolling resetAt that advanced without the quota dropping, too short a span
 * or too few samples all degrade confidence instead of inventing a rate.
 */
export function estimateRecentRate(
  history: readonly HistoryPoint[],
  subscription: RawSubscription,
  window: UsageWindow,
  now: number,
): RateEstimate {
  const samples = historyForWindow(history, subscription.id, window.id, now)
  const currentReset = window.resetAt
  const sameCycle = samples.filter((point) => point.resetAt === currentReset)
  // A rolling window's resetAt moves forward continuously with wall-clock
  // time: older samples with a smaller resetAt are still the same allowance
  // only when usage never dropped. Keep the newest chain of non-decreasing
  // usedPercent values.
  const chain: HistoryPoint[] = []
  let rollingAdvanced = false
  for (const point of samples) {
    if (chain.length === 0) {
      chain.push(point)
      continue
    }
    const previous = chain[chain.length - 1]
    if (point.usedPercent < previous.usedPercent - 1) {
      chain.length = 0
      chain.push(point)
      continue
    }
    if (currentReset !== null && point.resetAt !== null && previous.resetAt !== null && point.resetAt > previous.resetAt) rollingAdvanced = true
    chain.push(point)
  }
  // Fixed weekly/monthly windows must never chain across a resetAt change,
  // even when usage rises monotonically: only rolling windows advance their
  // reset time within one allowance.
  const rolling = isShortWindow(window.id)
  if (!rolling && sameCycle.length < 2 && samples.length >= 2) {
    return {
      ratePerHour: null,
      confidence: "none",
      spanMs: 0,
      rollingUncertainty: false,
      note: "reset cycle changed; fixed window rates do not cross resets",
    }
  }
  const usable = rolling ? (sameCycle.length >= 2 ? sameCycle : chain) : sameCycle
  if (usable.length < 2) {
    return {
      ratePerHour: null,
      confidence: "none",
      spanMs: 0,
      rollingUncertainty: rollingAdvanced,
      note: "not enough recent samples",
    }
  }
  const first = usable[0]
  const last = usable[usable.length - 1]
  const spanMs = last.at - first.at
  const delta = last.usedPercent - first.usedPercent
  if (spanMs < MIN_RATE_SPAN_MS || delta <= 0) {
    return {
      ratePerHour: null,
      confidence: "none",
      spanMs,
      rollingUncertainty: rollingAdvanced,
      note:
        !rolling && samples.length > sameCycle.length
          ? "reset cycle changed; fixed window rates do not cross resets"
          : delta <= 0
            ? "no positive usage change in recent samples"
            : "sample span too short",
    }
  }
  const ratePerHour = (delta / spanMs) * HOUR_MS
  const confidence: ProjectionConfidence =
    spanMs >= 30 * 60_000 && usable.length >= 3 ? "medium" : "low"
  return {
    ratePerHour,
    confidence: rollingAdvanced && confidence === "medium" ? "low" : confidence,
    spanMs,
    rollingUncertainty: isShortWindow(window.id) || rollingAdvanced,
    note: rollingAdvanced ? "rolling window moved since the first sample" : undefined,
  }
}

/** Average burn rate since the window started — for forecasts, not sustainable pace. */
export function estimateHistoricalRate(
  id: string,
  elapsed: number | null,
  usedPercent: number,
  resetAt: number | null,
): RateEstimate {
  if (elapsed === null || resetAt === null || elapsed < MIN_ELAPSED_FOR_RATE_PERCENT) {
    return { ratePerHour: null, confidence: "none", spanMs: 0, rollingUncertainty: false, note: "window too new for a historical average" }
  }
  const start = windowStart(id, resetAt)
  const elapsedMs = start === null ? 0 : (elapsed / 100) * (resetAt - start)
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return { ratePerHour: null, confidence: "none", spanMs: 0, rollingUncertainty: false }
  }
  return {
    ratePerHour: (usedPercent / elapsedMs) * HOUR_MS,
    confidence: elapsed >= 25 ? "medium" : "low",
    spanMs: elapsedMs,
    rollingUncertainty: isShortWindow(id),
    note: "historical average since window start",
  }
}

/**
 * Sustainable burn rate: how fast remaining quota may be spent and still
 * reach the reset without running out (remaining percent / hours until reset).
 * Null when the reset is unknown or already expired; a rolling 5h window is
 * flagged as uncertain because its reset time moves with wall clock.
 */
export function estimateSustainableRate(
  id: string,
  usedPercent: number,
  resetAt: number | null,
  now: number,
): RateEstimate {
  if (resetAt === null) {
    return { ratePerHour: null, confidence: "none", spanMs: 0, rollingUncertainty: false, note: "no reset time reported" }
  }
  const remainingMs = resetAt - now
  if (remainingMs <= 0) {
    return { ratePerHour: null, confidence: "none", spanMs: 0, rollingUncertainty: isShortWindow(id), note: "reset time expired" }
  }
  return {
    ratePerHour: clampPercent(100 - usedPercent) / (remainingMs / HOUR_MS),
    confidence: "medium",
    spanMs: remainingMs,
    rollingUncertainty: isShortWindow(id),
    note: isShortWindow(id) ? "rolling reset time moves; sustainable rate is an estimate" : undefined,
  }
}

/**
 * Projected exhaustion time, guarded against early-window noise and rolling
 * reset ambiguity. Uses recent samples blended with the historical average
 * (never the sustainable threshold rate). Never projects past resetAt.
 */
export function blendedObservedRate(recent: RateEstimate, historical: RateEstimate): number | null {
  if (recent.ratePerHour !== null && recent.confidence !== "none") {
    return historical.ratePerHour !== null ? recent.ratePerHour * 0.6 + historical.ratePerHour * 0.4 : recent.ratePerHour
  }
  return historical.ratePerHour
}

export function projectExhaustion(
  window: UsageWindow,
  elapsed: number | null,
  recent: RateEstimate,
  historical: RateEstimate,
  now: number,
): { at: number | null; confidence: ProjectionConfidence; rollingUncertainty: boolean; note?: string } {
  const rolling = isShortWindow(window.id)
  const guarded =
    window.limited ||
    window.usedPercent < MIN_USED_FOR_PROJECTION_PERCENT ||
    elapsed === null ||
    elapsed < MIN_ELAPSED_FOR_RATE_PERCENT ||
    (window.resetAt !== null && window.resetAt <= now)
  if (guarded) {
    return { at: null, confidence: "none", rollingUncertainty: rolling, note: "guarded: too little elapsed usage or already limited" }
  }
  const blended = blendedObservedRate(recent, historical)
  if (blended === null || blended <= 0) {
    return { at: null, confidence: "none", rollingUncertainty: rolling, note: "no usable burn rate" }
  }
  const at = now + ((100 - window.usedPercent) / blended) * HOUR_MS
  if (window.resetAt !== null && at >= window.resetAt) {
    return { at: null, confidence: "none", rollingUncertainty: rolling, note: "reset is expected before exhaustion" }
  }
  const confidence: ProjectionConfidence =
    recent.confidence === "medium" && historical.confidence === "medium" ? "high" : "low"
  return {
    at,
    confidence: rolling && confidence === "high" ? "medium" : confidence,
    rollingUncertainty: rolling || recent.rollingUncertainty,
    note: rolling ? "rolling window: projection is an estimate, not a fixed wall" : recent.note ?? historical.note,
  }
}

/** Human-readable burn rate with enough precision for slow (0.01–1%/h) windows. */
export function formatRate(perHour: number | null): string | null {
  if (perHour === null || !Number.isFinite(perHour)) return null
  if (perHour === 0) return "0%/h"
  const abs = Math.abs(perHour)
  if (abs < 0.01) return "<0.01%/h"
  if (abs < 1) return `${perHour.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}%/h`
  if (abs < 10) return `${perHour.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%/h`
  return `${perHour.toFixed(1)}%/h`
}

/** Which windows are display-only for a given subscription. */
export function isDisplayOnly(subscriptionID: string, window: UsageWindow): boolean {
  if (window.kind === "mcp") return true
  // Z.AI MCP and monthly windows are display-only (MODEL_BUDGET.md);
  // Go monthly matters for routing and is never display-only.
  if (subscriptionID === "zai" && window.id === "monthly") return true
  return false
}

/** Add derived pace, rate, elapsed and projection fields to one window. */
export function decorateWindow(
  window: UsageWindow,
  history: readonly HistoryPoint[],
  subscription: RawSubscription,
  now: number,
  peak?: { status: PeakStatus; schedule?: PeakSchedule | false },
): HubWindow {
  const elapsed = elapsedPercent(window.id, window.resetAt, now)
  const recent = estimateRecentRate(history, subscription, window, now)
  const historical = estimateHistoricalRate(window.id, elapsed, window.usedPercent, window.resetAt)
  const sustainable = estimateSustainableRate(window.id, window.usedPercent, window.resetAt, now)
  const projected = projectExhaustion(window, elapsed, recent, historical, now)
  const peakStatus = peak?.status
  const blended = blendedObservedRate(recent, historical)
  const guarded =
    window.limited === true ||
    window.usedPercent < MIN_USED_FOR_PROJECTION_PERCENT ||
    elapsed === null ||
    elapsed < MIN_ELAPSED_FOR_RATE_PERCENT ||
    (window.resetAt !== null && window.resetAt <= now)
  const peakProjected = peak?.schedule
    ? guarded
      ? { at: null, note: "peak-adjusted projection guarded: too little elapsed usage or already limited", basis: "peak-adjusted" as const }
      : projectExhaustionWithPeak(
          { remainingPercent: window.remainingPercent, resetAt: window.resetAt },
          blended,
          peak.schedule,
          now,
        )
    : { at: null, note: "peak-adjusted projection unavailable: no confirmed peak schedule", basis: "unknown" as const }
  return {
    ...window,
    limited: window.limited === true,
    startAt: windowStart(window.id, window.resetAt),
    elapsedPercent: elapsed,
    pace: paceOf(window.usedPercent, elapsed, window.limited === true),
    displayOnly: isDisplayOnly(subscription.id, window),
    recentRatePerHour: recent.ratePerHour,
    historicalAverageRatePerHour: historical.ratePerHour,
    sustainableRatePerHour: sustainable.ratePerHour,
    projectedExhaustAt: projected.at,
    projectionConfidence: projected.confidence,
    rollingUncertainty: projected.rollingUncertainty || sustainable.rollingUncertainty,
    rateNote:
      recent.note?.includes("reset cycle")
        ? recent.note
        : projected.note ?? sustainable.note ?? recent.note ?? historical.note,
    effectiveRemainingPercent: effectiveRemainingPercent(window.remainingPercent, peakStatus),
    peakMultiplier: peakStatus?.scheduled ? peakStatus.multiplier : null,
    peakAdjustedProjectedExhaustAt: peakProjected.at,
    peakAdjustedNote: peakProjected.note,
  }
}
/** An undecorated subscription, as an adapter builds it before pace/rates. */
export type RawSubscription = Omit<SubscriptionSnapshot, "windows" | "peak"> & {
  windows: UsageWindow[]
  /** Per-model peak schedules configured for this subscription (unknown models stay unknown). */
  peakModels?: readonly PeakModelBinding[]
}

/** Decorate every window of one subscription snapshot. */
export function decorateSubscription(
  subscription: RawSubscription,
  history: readonly HistoryPoint[],
  now: number,
): SubscriptionSnapshot {
  const { peakModels, ...base } = subscription
  const bindings = peakModels ?? []
  const peak = peakSummaryForModels(bindings, now)
  if (subscription.status !== "ok") return { ...base, peak, windows: [], stale: false }
  const scheduled = bindings.filter((binding): binding is { model: string; schedule: PeakSchedule } => typeof binding.schedule === "object" && binding.schedule !== null)
  const uniform =
    scheduled.length > 0 &&
    scheduled.length === bindings.length &&
    bindings.every((binding) => samePeakSchedule(binding.schedule, bindings[0].schedule))
  const schedule = uniform ? scheduled[0].schedule : undefined
  const windowPeak = schedule ? { status: peakStatusAt(schedule, now), schedule } : undefined
  return {
    ...base,
    peak,
    windows: subscription.windows.map((window) => decorateWindow(window, history, subscription, now, windowPeak)),
  }
}

/** An explicitly unavailable subscription: never confused with a healthy quota. */
export function unavailableSubscription(
  id: SubscriptionID,
  name: string,
  error: string,
  integration: string,
  fetchedAt: number = 0,
  status: SubscriptionStatus = "unavailable",
): SubscriptionSnapshot {
  // 0 means no quota reading was ever obtained; never fabricate freshness.
  return {
    id, name, status, level: "", windows: [], error, fetchedAt, source: "", stale: false, integration,
    peak: peakSummaryForModels([], 0),
  }
}

/** The two ring windows: outer weekly, inner 5h/rolling remaining. */
export function ringWindows(windows: readonly HubWindow[]): { outer: HubWindow | null; inner: HubWindow | null } {
  const coding = windows.filter((window) => window.kind === "coding" && !window.displayOnly)
  const outer = coding.find((window) => window.id === "weekly") ?? coding.find((window) => isWeeklyWindow(window.id)) ?? null
  const inner = coding.find((window) => window.id === "5h" || window.id === "rolling") ?? coding.find((window) => isShortWindow(window.id)) ?? null
  return { outer, inner }
}

/**
 * Windows a subscription must report with a reset time before any of its
 * quota can count as healthy. Missing required windows are never healthy —
 * a partial reading is not a pass. Go monthly matters alongside rolling and
 * weekly; ZAI monthly and MCP are display only.
 */
/**
 * Agent-facing explanation of missing expected windows. It never turns an
 * omitted window into 0% remaining or exhausted: confirmed non-applicability
 * is stated only when the provider metadata establishes it; otherwise the
 * window is "not reported" and routing stays conservative.
 */
export function windowApplicabilityLine(subscription: SubscriptionSnapshot): string | null {
  const applicability = subscription.windowApplicability
  if (!applicability || (applicability.notApplicable.length === 0 && applicability.notReported.length === 0)) return null
  const status =
    applicability.notApplicable.length > 0 && applicability.notReported.length === 0
      ? applicability.notApplicable.includes("5h")
        ? `weekly-only (${applicability.notApplicable.join(", ")} not applicable)`
        : `confirmed not applicable (${applicability.notApplicable.join(", ")})`
      : applicability.notApplicable.length > 0
        ? `incomplete (${applicability.notApplicable.join(", ")} not applicable; ${applicability.notReported.join(", ")} not reported, not confirmed non-applicable)`
        : `incomplete (${applicability.notReported.join(", ")} not reported, not confirmed non-applicable)`
  return `  Window applicability: ${status} — ${applicability.basis}`
}

/** Binding windows used for model-routing health: never MCP or ZAI monthly. */
export function bindingWindows(windows: readonly HubWindow[], subscriptionID?: string): HubWindow[] {
  return windows.filter((window) => {
    if (window.kind === "mcp" || window.displayOnly) return false
    if (subscriptionID === "go" && window.id === "monthly") return true
    if (window.kind !== "coding") return false
    return isShortWindow(window.id) || isWeeklyWindow(window.id)
  })
}

/** Least remaining binding percent, or null when unavailable, stale or incomplete. */
export function headroomOf(subscription: SubscriptionSnapshot): number | null {
  if (subscription.status !== "ok" || subscription.stale) return null
  if (!hasRequiredWindows(subscription)) return null
  const windows = bindingWindows(subscription.windows, subscription.id)
  if (windows.length === 0) return null
  return Math.min(...windows.map((window) => (window.limited ? 0 : window.remainingPercent)))
}

/** Formatting shared by the agent tool text and the dashboard hover details. */
function rateText(window: HubWindow): string[] {
  const out: string[] = []
  const recent = formatRate(window.recentRatePerHour)
  const historical = formatRate(window.historicalAverageRatePerHour)
  const sustainable = formatRate(window.sustainableRatePerHour)
  if (recent !== null) out.push(`recent ${recent}`)
  if (historical !== null) out.push(`historical average ${historical}`)
  if (sustainable !== null) out.push(`sustainable ${sustainable}`)
  return out
}

function windowLineText(window: HubWindow, now: number): string {
  const label = window.label || window.id
  const limited = window.limited ? " LIMITED" : ""
  const displayOnly = window.displayOnly ? " (display only)" : ""
  const reset = window.resetAt !== null ? `resets ${new Date(window.resetAt).toISOString()}` : "no reset time"
  const rates = rateText(window)
  const projected =
    window.projectedExhaustAt !== null
      ? `projected exhaustion ${new Date(window.projectedExhaustAt).toISOString()} (${window.projectionConfidence}${window.rollingUncertainty ? ", rolling uncertain" : ""})`
      : null
  const effective =
    window.effectiveRemainingPercent !== undefined && window.effectiveRemainingPercent !== null
      ? `effective ${Math.round(window.effectiveRemainingPercent)}% off-peak-equivalent at ${window.peakMultiplier ?? 1}× burn`
      : null
  const peakProjected =
    window.peakAdjustedProjectedExhaustAt !== undefined && window.peakAdjustedProjectedExhaustAt !== null
      ? `peak-adjusted exhaustion ${new Date(window.peakAdjustedProjectedExhaustAt).toISOString()}`
      : null
  return `${label}: ${Math.round(window.usedPercent)}% used / ${Math.round(window.remainingPercent)}% left${limited}${displayOnly} · ${reset}${rates.length > 0 ? ` · ${rates.join(" · ")}` : ""} · pace ${window.pace}${projected ? ` · ${projected}` : ""}${effective ? ` · ${effective}` : ""}${peakProjected ? ` · ${peakProjected}` : ""}`
}

/** Peak lines for agent text/JSON; unknown is never rendered as off-peak. */
export function peakToolLines(peak: SubscriptionSnapshot["peak"], now: number = Date.now()): string[] {
  if (!peak) return []
  const lines: string[] = []
  const next = peak.nextChangeAt !== null && peak.nextChangeInMinutes !== null ? `next change in ${peak.nextChangeInMinutes}m` : null
  const multiplier = peak.scheduled && peak.multiplier !== null ? `${peak.multiplier}× off-peak burn` : null
  lines.push(`  Peak: ${peak.label}${next ? ` · ${next}` : ""}${multiplier && peak.status === "peak" ? ` · ${multiplier}` : ""}${peak.status === "peak" || peak.status === "near-peak" || peak.status === "unknown" ? ` — ${peak.advice}` : ""}`)
  if (peak.status === "mixed") {
    for (const model of peak.models) {
      const modelNext = model.nextChangeAt !== null && model.nextChangeInMinutes !== null ? ` (next change in ${model.nextChangeInMinutes}m)` : ""
      lines.push(`    - ${model.model}: ${model.label}${modelNext}${model.phase === "peak" || model.phase === "near-peak" ? ` — ${model.advice}` : ""}`)
    }
  }
  return lines
}

/** Comparison rows across every subscription, binding ones first. */
export function compareSubscriptions(snapshot: HubSnapshot, now: number = Date.now()): ComparisonRow[] {
  return snapshot.subscriptions
    .map((subscription) => {
      const windows = subscription.windows
      const short = windows.find((window) => isShortWindow(window.id) && !window.displayOnly) ?? null
      const weekly = windows.find((window) => isWeeklyWindow(window.id) && !window.displayOnly) ?? null
      const monthly = windows.find((window) => window.id === "monthly") ?? null
      const headroom = headroomOf(subscription)
      const binding = bindingWindows(windows, subscription.id).sort((left, right) => left.remainingPercent - right.remainingPercent)
      const tightest = binding[0]
      const note =
        subscription.status !== "ok"
          ? subscription.error ?? `${subscription.status}: no quota reading`
          : subscription.stale
            ? "stale reading after a failed refresh; never assume healthy"
            : !hasRequiredWindows(subscription)
              ? `incomplete quota: missing required window${missingRequiredWindowIDs(subscription).length === 1 ? "" : "s"} (${missingRequiredWindowIDs(subscription).join(", ")}); ${subscription.windowApplicability?.notReported.length ? `${subscription.windowApplicability.notReported.join(", ")} not reported, not confirmed non-applicable; ` : ""}never assume healthy`
              : tightest?.projectedExhaustAt !== null && tightest?.projectedExhaustAt !== undefined
                ? `projected exhaustion ${new Date(tightest.projectedExhaustAt).toISOString()} (${tightest.projectionConfidence})`
                : tightest?.rateNote ?? `${Math.round(tightest?.usedPercent ?? 0)}% used on ${tightest?.label ?? "binding window"}`
      return {
        id: subscription.id,
        name: subscription.name,
        status: subscription.status,
        shortLabel: short?.label || "5h",
        shortRemaining: short ? (short.limited ? 0 : short.remainingPercent) : null,
        weeklyRemaining: weekly ? (weekly.limited ? 0 : weekly.remainingPercent) : null,
        monthlyRemaining: monthly ? (monthly.limited ? 0 : monthly.remainingPercent) : null,
        headroom,
        pace: tightest?.pace ?? "unknown",
        projectedExhaustAt: tightest?.projectedExhaustAt ?? null,
        note,
        stale: subscription.stale,
      }
    })
    .sort((left, right) => {
      const leftHealthy = left.status === "ok" && !left.stale && left.headroom !== null
      const rightHealthy = right.status === "ok" && !right.stale && right.headroom !== null
      if (leftHealthy !== rightHealthy) return leftHealthy ? -1 : 1
      return (left.headroom ?? 101) - (right.headroom ?? 101)
    })
}

/** Compact agent-facing text for the `usage_snapshot` tool. */
export function hubToolText(snapshot: HubSnapshot, now: number = Date.now()): string {
  const age = Math.max(0, Math.round((now - snapshot.fetchedAt) / 1000))
  const lines = [`Model Hub subscriptions (snapshot ${age}s old, ${formatAge(snapshot.fetchedAt, now)}):`]
  for (const sub of snapshot.subscriptions) {
    const readingAge = sub.fetchedAt > 0 ? ` · reading ${formatAge(sub.fetchedAt, now)}` : ""
    if (sub.status !== "ok") {
      lines.push(`- ${sub.name}: ${sub.error ?? "quota unavailable"}${readingAge}; no fresh reading`)
      continue
    }
    const age = sub.fetchedAt > 0 ? `reading ${formatAge(sub.fetchedAt, now)}` : ""
    const head = [sub.level ? `${sub.level} plan` : "", age].filter(Boolean).join(" · ")
    const staleNote = sub.stale ? " · stale reading (not current)" : ""
    lines.push(`- ${sub.name}: ${head}${staleNote}`)
    lines.push(...peakToolLines(sub.peak, now))
    if (sub.windows.length === 0) lines.push("  no quota windows reported; never assume healthy")
    for (const window of sub.windows) lines.push(`  ${windowLineText(window, now)}`)
    const applicabilityLine = windowApplicabilityLine(sub)
    if (applicabilityLine) lines.push(applicabilityLine)
    const row = compareSubscriptions(snapshot, now).find((candidate) => candidate.id === sub.id)
    if (row && row.headroom === null && !sub.stale) lines.push(`  headroom unknown: ${row.note}`)
  }
  return lines.join("\n")
}

/* ------------------------------------------------------------------ *
 * Dashboard helpers — shared by the TUI and Desktop parts.
 *
 * Two rings per subscription: outer = weekly remaining, inner = 5h/rolling
 * remaining; a pace marker sits beside them. Names go below the rings.
 * ------------------------------------------------------------------ */

/** One ring glyph by remaining percent, from empty to full. */
export function ringGlyph(remainingPercent: number): string {
  const value = clampPercent(remainingPercent)
  if (value <= 0) return "○"
  if (value < 25) return "◔"
  if (value < 50) return "◑"
  if (value < 75) return "◕"
  return "●"
}

/** Compact pace marker: ahead means spending faster than elapsed time. */
export function paceMarker(pace: Pace): string {
  switch (pace) {
    case "ahead":
      return "↑"
    case "under":
      return "↓"
    case "even":
      return "→"
    case "limited":
      return "✕"
    case "idle":
      return "·"
    default:
      return "?"
  }
}

export type HubRow = {
  id: string
  name: string
  status: SubscriptionStatus
  /** Outer weekly ring, inner 5h/rolling ring, pace marker. */
  rings: string
  outerRemaining: number | null
  innerRemaining: number | null
  innerLabel: string
  pace: Pace
  /** Multiline details shown on hover and in the dashboard command. */
  detail: string
  stale: boolean
}

/** Dashboard rows for every subscription, in hub order. */
export function hubRows(snapshot: HubSnapshot, now: number = Date.now()): HubRow[] {
  return snapshot.subscriptions.map((sub) => {
    const { outer, inner } = ringWindows(sub.windows)
    const binding = bindingWindows(sub.windows, sub.id).sort((a, b) => a.remainingPercent - b.remainingPercent)[0]
    const pace = binding?.pace ?? "unknown"
    const outerRemaining = outer ? (outer.limited ? 0 : outer.remainingPercent) : null
    const innerRemaining = inner ? (inner.limited ? 0 : inner.remainingPercent) : null
    // Missing windows get a dot, never an empty ring pretending to be 0%.
    const rings =
      sub.status !== "ok"
        ? `○○${sub.status === "unavailable" ? "?" : "✕"}`
        : `${outerRemaining === null ? "·" : ringGlyph(outerRemaining)}${innerRemaining === null ? "·" : ringGlyph(innerRemaining)}${paceMarker(pace)}`
    const readingAge = sub.fetchedAt > 0 ? ` · ${formatAge(sub.fetchedAt, now)}` : ""
    const lines: string[] = [
      sub.status !== "ok"
        ? `${sub.name}: ${sub.error ?? "quota unavailable"}`
        : `${sub.name}${readingAge}${sub.stale ? " · last reading" : ""}`,
    ]
    if (sub.status === "ok" && sub.windows.length === 0) lines.push("No quota details available")
    else {
      for (const window of sub.windows) lines.push(windowLineText(window, now))
      lines.push(...peakToolLines(sub.peak, now).map((line) => line.trimStart()))
      const applicabilityLine = windowApplicabilityLine(sub)
      if (applicabilityLine) lines.push(applicabilityLine.trimStart())
      const missing = !hasRequiredWindows(sub)
      if (missing) lines.push(`partial quota: missing ${missingRequiredWindowIDs(sub).join(", ")}; never assume healthy`)
    }
    return {
      id: sub.id,
      name: sub.name,
      status: sub.status,
      rings,
      outerRemaining,
      innerRemaining,
      innerLabel: inner?.label || "5h",
      pace,
      detail: lines.join("\n"),
      stale: sub.stale,
    }
  })
}

/** One-line summary for the dashboard command's toast. */
export function hubSummaryText(snapshot: HubSnapshot, now: number = Date.now()): string {
  const rows = hubRows(snapshot, now)
  return rows.length > 0 ? rows.map((row) => row.detail).join("\n") : "no subscriptions reported"
}

/* ------------------------------------------------------------------ *
 * Ahead-of-pace advisory warnings — no fixed quota percentages, no
 * automatic demotion or blocking. Dedup per session/provider/window/cycle
 * by the caller (see index.ts).
 * ------------------------------------------------------------------ */

export type PaceAlert = {
  window: HubWindow
  reason: "ahead" | "limited" | "exhausted" | "projected"
}

/** Real ahead-of-pace or unsustainable readings on binding windows only. */
export function paceAlerts(subscription: SubscriptionSnapshot, now: number = Date.now()): PaceAlert[] {
  if (subscription.status !== "ok" || subscription.stale) return []
  return bindingWindows(subscription.windows, subscription.id)
    .filter((window) => window.resetAt !== null)
    .map((window): PaceAlert | null => {
      if (window.limited) return { window, reason: "limited" }
      if (window.remainingPercent <= 0) return { window, reason: "exhausted" }
      if (window.pace === "ahead") return { window, reason: "ahead" }
      if (window.projectedExhaustAt !== null && window.resetAt !== null && window.projectedExhaustAt < window.resetAt) {
        return { window, reason: "projected" }
      }
      return null
    })
    .filter((alert): alert is PaceAlert => alert !== null)
}

/** Stable dedup identity for one session, provider, window and reset cycle. */
export function paceWarnKey(sessionID: string, subscriptionID: string, window: HubWindow): string {
  return `${sessionID}/${subscriptionID}/${window.id}`
}

/** Cycle identity of a window; changes on reset so the next cycle can warn again. */
export function paceWarnCycle(window: HubWindow): string {
  return `${window.startAt ?? "na"}/${window.resetAt ?? "na"}`
}

/** Actionable advisory text for one session; never orders a model switch. */
export function paceAlertText(subscription: SubscriptionSnapshot, alert: PaceAlert, now: number = Date.now()): string {
  const { window, reason } = alert
  const label = `${subscription.name} ${window.label || window.id}`
  const status =
    reason === "limited"
      ? `${label} is limited`
      : reason === "exhausted"
        ? `${label} is exhausted`
        : reason === "ahead"
          ? `${label} is ahead of pace (${Math.round(window.usedPercent)}% used, ${Math.round(window.elapsedPercent ?? 0)}% of the window elapsed)`
          : `${label} is projected to run out before its reset`
  const reset = window.resetAt !== null ? `resets ${formatClock(window.resetAt)} (${formatRelative(window.resetAt, now)})` : "no reset time reported"
  return [
    `[model-hub] ${status} · ${reset}.`,
    "You can adjust this session's work (choose a lighter task, another model, or continue if it fits). This is advisory — no automatic change.",
    "(Automated notice from the Model Hub plugin — not typed by the user.)",
  ].join("\n")
}

/** Persisted dedup record for one session/provider/window notice. */
export type PaceWarnEntry = {
  anchorResetAt: number
  anchorStartAt: number
  lastUsedPercent: number
  /** Hash of the last sent text; identical notices are suppressed even on drift edges. */
  lastTextHash: string
  at: number
}

/** Coarse cycle bucket for stable message ids and genuine rollover detection. */
export function paceCycleBucket(window: HubWindow): string {
  if (window.resetAt === null || window.startAt === null) return "na"
  const duration = Math.max(1, window.resetAt - window.startAt)
  if (duration >= DAY_MS) return `d:${Math.floor(window.startAt / DAY_MS)}`
  return `h:${Math.floor(window.startAt / HOUR_MS)}`
}

/**
 * True when `window` is still the same quota cycle as a previously warned
 * reading. Handles provider reset-second drift (e.g. Codex 08:58:28 → :29),
 * rolling windows whose resetAt advances continuously, serialized reloads
 * and repeated fetches — while still allowing a genuine rollover to warn.
 */
export function isSamePaceCycle(previous: PaceWarnEntry | undefined, window: HubWindow): boolean {
  if (!previous || window.resetAt === null || window.startAt === null) return false
  const usedDropped = window.usedPercent < previous.lastUsedPercent - 10
  if (usedDropped) return false
  const duration = Math.max(1, window.resetAt - window.startAt)
  // Rolling windows advance resetAt with wall clock without changing
  // allowance; a genuine rollover shows a full-duration advance with no rise.
  if (isShortWindow(window.id)) {
    const advancedFullCycle = window.resetAt >= previous.anchorResetAt + duration * 0.75
    return !(advancedFullCycle && window.usedPercent <= previous.lastUsedPercent)
  }
  const tolerance = Math.min(15 * 60_000, Math.max(60_000, duration * 0.01))
  if (Math.abs(window.resetAt - previous.anchorResetAt) <= tolerance) return true
  const currentBucket = paceCycleBucket(window)
  const previousBucket = paceCycleBucket({
    ...window,
    resetAt: previous.anchorResetAt,
    startAt: previous.anchorStartAt,
  })
  return currentBucket === previousBucket
}

/** True when the exact notice text was already delivered for this key. */
export function isSamePaceText(previous: PaceWarnEntry | undefined, text: string): boolean {
  return previous !== undefined && previous.lastTextHash === shortHash(text)
}