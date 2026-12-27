import type { PeakModelInfo, PeakPhase, PeakSummary } from "./rpc.js"
export type { PeakPhase } from "./rpc.js"

export const DEFAULT_NEAR_PEAK_MINUTES = 30

export type PeakSchedule = {
  timezone: string
  /** ISO weekdays: 1 = Monday … 7 = Sunday. */
  days: number[]
  startMinute: number
  endMinute: number
  /** Usage multiplier vs provider standard rate during off-peak hours. */
  offPeakRate: number
  /** Usage multiplier vs provider standard rate during peak hours. */
  peakRate: number
  nearPeakMinutes: number
  source?: string
  plan?: string
  note?: string
}

export type PeakPartial = Partial<PeakSchedule> & { start?: string; end?: string }

export type PeakStatus = {
  scheduled: boolean
  phase: PeakPhase
  peak: boolean
  nearPeak: boolean
  approachingPeak: boolean
  /** Current metered usage multiplier relative to the off-peak baseline. */
  multiplier: number | null
  currentRate: number | null
  offPeakRate: number | null
  peakRate: number | null
  nextChangeAt: number | null
  nextChangeInMinutes: number | null
  nextPhase: "peak" | "off-peak" | null
  nextMultiplier: number | null
  nearPeakMinutes: number | null
  timezone: string | null
  days: number[] | null
  startMinute: number | null
  endMinute: number | null
  source?: string
  plan?: string
  label: string
  advice: string
}

export type PeakModelBinding = { model: string; schedule?: PeakSchedule | false }

export const DEFAULT_ZAI_PEAK_SCHEDULE: PeakSchedule = {
  timezone: "Asia/Singapore",
  days: [1, 2, 3, 4, 5],
  startMinute: 14 * 60,
  endMinute: 18 * 60,
  offPeakRate: 0.5,
  peakRate: 1,
  nearPeakMinutes: 30,
  source: "https://docs.z.ai/devpack/overview",
  plan: "Z.AI GLM Coding Plan credits-based (current)",
}

export function trimPeakNumber(value: number): string {
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
}

export function formatClock(minute: number | null): string {
  if (minute === null || !Number.isFinite(minute)) return "—"
  const bounded = Math.min(1440, Math.max(0, Math.round(minute)))
  const h = Math.floor(bounded / 60)
  const m = bounded % 60
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
}

export function unknownPeakStatus(nearPeakMinutes: number | null = null): PeakStatus {
  return {
    scheduled: false,
    phase: "unknown",
    peak: false,
    nearPeak: false,
    approachingPeak: false,
    multiplier: null,
    currentRate: null,
    offPeakRate: null,
    peakRate: null,
    nextChangeAt: null,
    nextChangeInMinutes: null,
    nextPhase: null,
    nextMultiplier: null,
    nearPeakMinutes,
    timezone: null,
    days: null,
    startMinute: null,
    endMinute: null,
    label: "no confirmed peak schedule",
    advice: "No confirmed peak schedule for this subscription/model; do not assume off-peak.",
  }
}

/** Schedule-window-only label for legacy single-provider widgets (no universal rate claim). */
export function peakWindowLabel(status: PeakStatus): string {
  if (!status.scheduled) return "peak schedule unknown"
  if (status.peak) return "peak hours"
  if (status.nearPeak) return `peak in ${status.nextChangeInMinutes ?? "?"}m`
  return "off-peak"
}

const FIXED_OFFSETS: Record<string, number> = {
  "Asia/Singapore": 8 * 60,
  "UTC": 0,
  "Etc/UTC": 0,
}

function fixedLocal(ts: number, offsetMinutes: number): { year: number; month: number; day: number; minuteOfDay: number; isoWeekday: number } {
  const date = new Date(ts + offsetMinutes * 60_000)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    minuteOfDay: date.getUTCHours() * 60 + date.getUTCMinutes(),
    isoWeekday: date.getUTCDay() === 0 ? 7 : date.getUTCDay(),
  }
}

function fixedNextTransition(schedule: PeakSchedule, now: number, offsetMinutes: number, local: ReturnType<typeof fixedLocal>): { at: number; phase: "peak" | "off-peak" } | null {
  let best: { at: number; phase: "peak" | "off-peak" } | null = null
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const date = new Date(Date.UTC(local.year, local.month - 1, local.day + dayOffset))
    const probe = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 12) + offsetMinutes * 60_000)
    const weekday = probe.getUTCDay() === 0 ? 7 : probe.getUTCDay()
    if (!schedule.days.includes(weekday)) continue
    for (const [minute, phase] of [[schedule.startMinute, "peak"], [schedule.endMinute, "off-peak"]] as const) {
      const at = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, minute) - offsetMinutes * 60_000
      if (at > now && (!best || at < best.at)) best = { at, phase }
    }
  }
  return best
}

function fixedTimeLabel(ts: number, offsetMinutes: number): string {
  const local = fixedLocal(ts, offsetMinutes)
  return `${String(Math.floor(local.minuteOfDay / 60)).padStart(2, "0")}:${String(local.minuteOfDay % 60).padStart(2, "0")}`
}

/**
 * Fixed-offset evaluator used by the legacy Z.AI widget / server legacy tool
 * (which only needs the default Asia/Singapore schedule). Full IANA/DST
 * schedules are evaluated in peakEval.ts.
 */
export function fixedOffsetPeakStatus(schedule: PeakSchedule | undefined | false, now: number): PeakStatus {
  if (!schedule) return unknownPeakStatus()
  const offsetMinutes = FIXED_OFFSETS[schedule.timezone]
  if (offsetMinutes === undefined) return unknownPeakStatus(schedule.nearPeakMinutes)
  const local = fixedLocal(now, offsetMinutes)
  const inWindow = schedule.days.includes(local.isoWeekday) && local.minuteOfDay >= schedule.startMinute && local.minuteOfDay < schedule.endMinute
  const next = fixedNextTransition(schedule, now, offsetMinutes, local)
  const ratio = schedule.peakRate / schedule.offPeakRate
  const msToNext = next ? Math.max(0, next.at - now) : null
  const nextInMinutes = msToNext === null ? null : Math.ceil(msToNext / 60_000)
  const nearPeak = !inWindow && next !== null && next.phase === "peak" && schedule.nearPeakMinutes > 0 && next.at - now <= schedule.nearPeakMinutes * 60_000
  const phase: PeakPhase = inWindow ? "peak" : nearPeak ? "near-peak" : "off-peak"
  const currentRate = inWindow ? schedule.peakRate : schedule.offPeakRate
  const multiplier = inWindow ? ratio : 1
  const nextMultiplier = next ? (next.phase === "peak" ? ratio : 1) : null
  const ratioText = `${trimPeakNumber(ratio)}×`
  const rateText = `${trimPeakNumber(schedule.peakRate)}× std`
  const offPeakText = `${trimPeakNumber(schedule.offPeakRate)}× std`
  let label: string
  let advice: string
  if (inWindow) {
    label = `peak ${ratioText} off-peak (${rateText})`
    const until = next ? ` until ${fixedTimeLabel(next.at, offsetMinutes)} ${schedule.timezone} (in ${nextInMinutes}m)` : ""
    advice = `Peak now${until}: ${ratioText} off-peak burn (${rateText}). Prefer an eligible non-peak model; if this model is required, expect ~${ratioText} faster quota use.`
  } else if (nearPeak && next) {
    label = `peak in ${nextInMinutes}m (${ratioText})`
    advice = `Peak starts in ${nextInMinutes}m at ${fixedTimeLabel(next.at, offsetMinutes)} ${schedule.timezone} (${ratioText} off-peak burn). Prefer an eligible non-peak model now or finish before peak.`
  } else {
    label = `off-peak (${offPeakText})`
    const nextText = next ? `; peak starts in ${nextInMinutes}m at ${fixedTimeLabel(next.at, offsetMinutes)} ${schedule.timezone}` : ""
    advice = `Off-peak now (${offPeakText})${nextText}.`
  }
  return {
    scheduled: true,
    phase,
    peak: inWindow,
    nearPeak,
    approachingPeak: nearPeak,
    multiplier,
    currentRate,
    offPeakRate: schedule.offPeakRate,
    peakRate: schedule.peakRate,
    nextChangeAt: next?.at ?? null,
    nextChangeInMinutes: nextInMinutes,
    nextPhase: next?.phase ?? null,
    nextMultiplier,
    nearPeakMinutes: schedule.nearPeakMinutes,
    timezone: schedule.timezone,
    days: [...schedule.days],
    startMinute: schedule.startMinute,
    endMinute: schedule.endMinute,
    ...(schedule.source ? { source: schedule.source } : {}),
    ...(schedule.plan ? { plan: schedule.plan } : {}),
    label,
    advice,
  }
}
