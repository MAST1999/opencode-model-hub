import type { HubWindow, PeakModelInfo, PeakSummary } from "./rpc.js"
import {
  DEFAULT_NEAR_PEAK_MINUTES,
  trimPeakNumber,
  unknownPeakStatus,
  type PeakModelBinding,
  type PeakPartial,
  type PeakPhase,
  type PeakSchedule,
  type PeakStatus,
} from "./peak.js"

export { DEFAULT_NEAR_PEAK_MINUTES }
export type { PeakModelBinding, PeakPartial, PeakSchedule, PeakStatus }

/** Validates one partial override; unresolved fields are allowed for layered merging. */
export function parsePeakPartial(raw: unknown, where = "peak"): { valid: boolean; errors: string[]; partial: PeakPartial } {
  const errors: string[] = []
  const partial: PeakPartial = {}
  if (!isRecord(raw)) return { valid: false, errors: [`${where} must be an object`], partial }
  const allowed = new Set([
    "timezone", "days", "start", "end", "startMinute", "endMinute",
    "offPeakRate", "peakRate", "nearPeakMinutes", "source", "plan", "note",
  ])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) errors.push(`${where}.${key}: unknown peak field`)

  if (raw.timezone !== undefined) {
    if (typeof raw.timezone !== "string" || !raw.timezone.trim() || !isValidTimeZone(raw.timezone.trim())) {
      errors.push(`${where}.timezone must be a valid IANA timezone`)
    } else partial.timezone = raw.timezone.trim()
  }
  if (raw.days !== undefined) {
    if (!Array.isArray(raw.days)) errors.push(`${where}.days must be an array of ISO weekdays 1-7`)
    else {
      const days: number[] = []
      for (const day of raw.days) {
        if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7) {
          errors.push(`${where}.days entries must be integers 1-7`)
          continue
        }
        if (!days.includes(day)) days.push(day)
      }
      if (days.length === 0) errors.push(`${where}.days must contain at least one weekday`)
      else partial.days = days.sort((a, b) => a - b)
    }
  }
  if (raw.start !== undefined) {
    const minute = parseClock(raw.start, false)
    if (minute === null) errors.push(`${where}.start must be HH:MM (00:00-23:59)`)
    else partial.startMinute = minute
  }
  if (raw.end !== undefined) {
    const minute = parseClock(raw.end, true)
    if (minute === null) errors.push(`${where}.end must be HH:MM (00:00-24:00)`)
    else partial.endMinute = minute
  }
  if (raw.startMinute !== undefined) {
    if (typeof raw.startMinute !== "number" || !Number.isInteger(raw.startMinute) || raw.startMinute < 0 || raw.startMinute >= 1440) {
      errors.push(`${where}.startMinute must be an integer 0-1439`)
    } else partial.startMinute = raw.startMinute
  }
  if (raw.endMinute !== undefined) {
    if (typeof raw.endMinute !== "number" || !Number.isInteger(raw.endMinute) || raw.endMinute <= 0 || raw.endMinute > 1440) {
      errors.push(`${where}.endMinute must be an integer 1-1440`)
    } else partial.endMinute = raw.endMinute
  }
  const rate = (field: "offPeakRate" | "peakRate") => {
    const value = raw[field]
    if (value === undefined) return
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      errors.push(`${where}.${field} must be a positive number`)
    } else partial[field] = value
  }
  rate("offPeakRate")
  rate("peakRate")
  if (raw.nearPeakMinutes !== undefined) {
    if (typeof raw.nearPeakMinutes !== "number" || !Number.isFinite(raw.nearPeakMinutes) || raw.nearPeakMinutes < 0 || raw.nearPeakMinutes > 10080) {
      errors.push(`${where}.nearPeakMinutes must be a number 0-10080`)
    } else partial.nearPeakMinutes = Math.floor(raw.nearPeakMinutes)
  }
  for (const field of ["source", "plan", "note"] as const) {
    const value = raw[field]
    if (value === undefined) continue
    if (typeof value !== "string") errors.push(`${where}.${field} must be a string`)
    else partial[field] = value
  }
  return { valid: errors.length === 0, errors, partial }
}

export function mergePeakPartials(base: PeakPartial | undefined, next: PeakPartial | undefined): PeakPartial | undefined {
  if (!base) return next ? { ...next } : undefined
  if (!next) return { ...base }
  return { ...base, ...next }
}

/** Resolves a partial into a complete schedule, or reports missing/invalid fields. */
export function resolvePeakSchedule(
  partial: PeakPartial | undefined,
  defaultNearPeakMinutes: number = DEFAULT_NEAR_PEAK_MINUTES,
  where = "peak",
): { schedule?: PeakSchedule; errors: string[] } {
  if (!partial) return { errors: [] }
  const errors: string[] = []
  const missing: string[] = []
  if (!partial.timezone) missing.push("timezone")
  if (!partial.days) missing.push("days")
  if (partial.startMinute === undefined) missing.push("start")
  if (partial.endMinute === undefined) missing.push("end")
  if (partial.offPeakRate === undefined) missing.push("offPeakRate")
  if (partial.peakRate === undefined) missing.push("peakRate")
  if (missing.length > 0) {
    errors.push(`${where}: incomplete peak schedule (missing ${missing.join(", ")})`)
    return { errors }
  }
  if (partial.startMinute! >= partial.endMinute!) errors.push(`${where}: end must be after start (same-day windows only)`)
  if (partial.peakRate! <= partial.offPeakRate!) errors.push(`${where}: peakRate must be greater than offPeakRate`)
  if (errors.length > 0) return { errors }
  return {
    errors,
    schedule: {
      timezone: partial.timezone!,
      days: [...partial.days!],
      startMinute: partial.startMinute!,
      endMinute: partial.endMinute!,
      offPeakRate: partial.offPeakRate!,
      peakRate: partial.peakRate!,
      nearPeakMinutes: partial.nearPeakMinutes ?? defaultNearPeakMinutes,
      ...(partial.source ? { source: partial.source } : {}),
      ...(partial.plan ? { plan: partial.plan } : {}),
      ...(partial.note ? { note: partial.note } : {}),
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseClock(value: unknown, allow24: boolean): number | null {
  if (typeof value !== "string") return null
  const match = /^([0-1]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim())
  if (match) return Number(match[1]) * 60 + Number(match[2])
  if (allow24 && value.trim() === "24:00") return 1440
  return null
}

export function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(0)
    return true
  } catch {
    return false
  }
}

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; isoWeekday: number }
const formatterCache = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    })
    formatterCache.set(timezone, formatter)
  }
  return formatter
}

const weekdayNumbers: Record<string, number> = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

export function localPartsAt(timestamp: number, timezone: string): LocalParts {
  const parts = formatterFor(timezone).formatToParts(new Date(timestamp))
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? ""
  const hour = Number(get("hour")) % 24
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour,
    minute: Number(get("minute")),
    second: Number(get("second")),
    isoWeekday: weekdayNumbers[get("weekday")] ?? 1,
  }
}

function offsetMsAt(timestamp: number, timezone: string): number {
  const parts = localPartsAt(timestamp, timezone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return asUtc - Math.floor(timestamp / 1000) * 1000
}

function localWallToUtc(year: number, month: number, day: number, minuteOfDay: number, timezone: string): number {
  const guess = Date.UTC(year, month - 1, day, 0, minuteOfDay, 0)
  let timestamp = guess - offsetMsAt(guess, timezone)
  for (let i = 0; i < 2; i++) {
    const next = guess - offsetMsAt(timestamp, timezone)
    if (next === timestamp) break
    timestamp = next
  }
  return timestamp
}

function localDayAt(parts: LocalParts, dayOffset: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

export function localTimeLabel(timestamp: number, timezone: string): string {
  const parts = localPartsAt(timestamp, timezone)
  return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`
}

function nextTransition(schedule: PeakSchedule, now: number, local: LocalParts): { at: number; phase: "peak" | "off-peak" } | null {
  let best: { at: number; phase: "peak" | "off-peak" } | null = null
  for (let offset = 0; offset <= 8; offset++) {
    const date = localDayAt(local, offset)
    const probe = localWallToUtc(date.year, date.month, date.day, 12 * 60, schedule.timezone)
    const weekday = localPartsAt(probe, schedule.timezone).isoWeekday
    if (!schedule.days.includes(weekday)) continue
    const start = localWallToUtc(date.year, date.month, date.day, schedule.startMinute, schedule.timezone)
    const end = localWallToUtc(date.year, date.month, date.day, schedule.endMinute, schedule.timezone)
    for (const candidate of [{ at: start, phase: "peak" as const }, { at: end, phase: "off-peak" as const }]) {
      if (candidate.at > now && (!best || candidate.at < best.at)) best = candidate
    }
  }
  return best
}

export function peakStatusAt(schedule: PeakSchedule | undefined | false, now: number = Date.now()): PeakStatus {
  if (!schedule) return unknownPeakStatus()
  if (!isValidTimeZone(schedule.timezone)) return unknownPeakStatus(schedule.nearPeakMinutes)
  const local = localPartsAt(now, schedule.timezone)
  const minuteOfDay = local.hour * 60 + local.minute
  const inWindow = schedule.days.includes(local.isoWeekday) && minuteOfDay >= schedule.startMinute && minuteOfDay < schedule.endMinute
  const next = nextTransition(schedule, now, local)
  const ratio = schedule.peakRate / schedule.offPeakRate
  const msToNext = next ? Math.max(0, next.at - now) : null
  const nextInMinutes = msToNext === null ? null : Math.ceil(msToNext / 60_000)
  const nearPeak =
    !inWindow &&
    next !== null &&
    next.phase === "peak" &&
    schedule.nearPeakMinutes > 0 &&
    next.at - now <= schedule.nearPeakMinutes * 60_000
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
    const until = next ? ` until ${localTimeLabel(next.at, schedule.timezone)} ${schedule.timezone} (in ${nextInMinutes}m)` : ""
    advice = `Peak now${until}: ${ratioText} off-peak burn (${rateText}). Prefer an eligible non-peak model; if this model is required, expect ~${ratioText} faster quota use.`
  } else if (nearPeak && next) {
    label = `peak in ${nextInMinutes}m (${ratioText})`
    advice = `Peak starts in ${nextInMinutes}m at ${localTimeLabel(next.at, schedule.timezone)} ${schedule.timezone} (${ratioText} off-peak burn). Prefer an eligible non-peak model now or finish before peak.`
  } else {
    label = `off-peak (${offPeakText})`
    const nextText = next ? `; peak starts in ${nextInMinutes}m at ${localTimeLabel(next.at, schedule.timezone)} ${schedule.timezone}` : ""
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

export function samePeakSchedule(left: PeakSchedule | undefined | false, right: PeakSchedule | undefined | false): boolean {
  if (!left || !right) return left === right
  return (
    left.timezone === right.timezone &&
    left.startMinute === right.startMinute &&
    left.endMinute === right.endMinute &&
    left.offPeakRate === right.offPeakRate &&
    left.peakRate === right.peakRate &&
    left.nearPeakMinutes === right.nearPeakMinutes &&
    left.days.length === right.days.length &&
    left.days.every((day, index) => day === right.days[index])
  )
}

export function peakModelInfo(model: string, schedule: PeakSchedule | undefined | false, now: number): PeakModelInfo {
  const status = peakStatusAt(schedule, now)
  return {
    model,
    scheduled: status.scheduled,
    phase: status.phase,
    peak: status.peak,
    nearPeak: status.nearPeak,
    label: status.label,
    multiplier: status.multiplier,
    currentRate: status.currentRate,
    offPeakRate: status.offPeakRate,
    peakRate: status.peakRate,
    nextChangeAt: status.nextChangeAt,
    nextChangeInMinutes: status.nextChangeInMinutes,
    nextPhase: status.nextPhase,
    nearPeakMinutes: status.nearPeakMinutes,
    ...(status.source ? { source: status.source } : {}),
    ...(status.plan ? { plan: status.plan } : {}),
    advice: status.advice,
  }
}

export function peakSummaryForModels(bindings: readonly PeakModelBinding[], now: number): PeakSummary {
  const models = bindings.map((binding) => peakModelInfo(binding.model, binding.schedule, now))
  if (bindings.length === 0) {
    const status = unknownPeakStatus()
    return {
      scheduled: false,
      status: "unknown",
      label: status.label,
      multiplier: null,
      currentRate: null,
      offPeakRate: null,
      peakRate: null,
      nextChangeAt: null,
      nextChangeInMinutes: null,
      nextPhase: null,
      nearPeakMinutes: null,
      advice: status.advice,
      models: [],
    }
  }
  const scheduledBindings = bindings.filter((binding): binding is { model: string; schedule: PeakSchedule } => typeof binding.schedule === "object" && binding.schedule !== null)
  const allScheduled = scheduledBindings.length === bindings.length
  const identical = allScheduled && bindings.every((binding) => samePeakSchedule(binding.schedule, bindings[0].schedule))
  if (identical && scheduledBindings.length > 0) {
    const status = peakStatusAt(scheduledBindings[0].schedule, now)
    return {
      scheduled: true,
      status: status.phase,
      label: status.label,
      multiplier: status.multiplier,
      currentRate: status.currentRate,
      offPeakRate: status.offPeakRate,
      peakRate: status.peakRate,
      nextChangeAt: status.nextChangeAt,
      nextChangeInMinutes: status.nextChangeInMinutes,
      nextPhase: status.nextPhase,
      nearPeakMinutes: status.nearPeakMinutes,
      timezone: status.timezone ?? undefined,
      ...(status.source ? { source: status.source } : {}),
      ...(status.plan ? { plan: status.plan } : {}),
      advice: status.advice,
      models,
    }
  }
  const anyScheduled = scheduledBindings.length > 0
  const status: PeakSummary["status"] = anyScheduled ? "mixed" : "unknown"
  const first = models.find((model) => model.scheduled)
  const label = anyScheduled
    ? `varies by model (${models.map((model) => `${model.model.split("/").pop()}: ${model.phase === "unknown" ? "no schedule" : model.phase}`).join(", ")})`
    : "no confirmed peak schedule"
  const advice = anyScheduled
    ? "Peak status varies by model; check per-model entries before choosing. Unknown models are not assumed off-peak."
    : "No confirmed peak schedule for this subscription/model; do not assume off-peak."
  return {
    scheduled: anyScheduled,
    status,
    label,
    multiplier: null,
    currentRate: null,
    offPeakRate: null,
    peakRate: null,
    nextChangeAt: null,
    nextChangeInMinutes: null,
    nextPhase: null,
    nearPeakMinutes: first?.nearPeakMinutes ?? null,
    ...(first?.source ? { source: first.source } : {}),
    ...(first?.plan ? { plan: first.plan } : {}),
    advice,
    models,
  }
}

export function currentPeakMultiplier(schedule: PeakSchedule | undefined | false, now: number): number | null {
  const status = peakStatusAt(schedule, now)
  return status.scheduled ? status.multiplier : null
}

export function effectiveRemainingPercent(remainingPercent: number, status: PeakStatus | undefined): number | null {
  if (!status || !status.scheduled || status.multiplier === null || status.multiplier <= 0) return null
  return Math.min(100, Math.max(0, remainingPercent / status.multiplier))
}

export type PeakProjection = { at: number | null; note?: string; basis: "peak-adjusted" | "unknown" }

export function projectExhaustionWithPeak(
  window: { remainingPercent: number; resetAt: number | null },
  observedRatePerHour: number | null,
  schedule: PeakSchedule | undefined | false,
  now: number,
): PeakProjection {
  if (!schedule) return { at: null, basis: "unknown", note: "peak projection unavailable: no confirmed peak schedule" }
  if (observedRatePerHour === null || !Number.isFinite(observedRatePerHour) || observedRatePerHour <= 0) {
    return { at: null, basis: "peak-adjusted", note: "no usable observed burn rate for peak-adjusted projection" }
  }
  let status = peakStatusAt(schedule, now)
  if (!status.scheduled || status.multiplier === null) {
    return { at: null, basis: "unknown", note: "peak projection unavailable: invalid schedule" }
  }
  const demandPerHour = observedRatePerHour / status.multiplier
  if (!Number.isFinite(demandPerHour) || demandPerHour <= 0) return { at: null, basis: "peak-adjusted", note: "no usable observed burn rate" }
  let remaining = Math.max(0, window.remainingPercent)
  if (remaining <= 0) return { at: now, basis: "peak-adjusted", note: "peak-adjusted projection: remaining quota is zero" }
  let cursor = now
  for (let step = 0; step < 200; step++) {
    status = peakStatusAt(schedule, cursor)
    if (!status.scheduled || status.multiplier === null) return { at: null, basis: "unknown", note: "peak projection unavailable: invalid schedule" }
    const ratePerHour = demandPerHour * status.multiplier
    const nextAt = status.nextChangeAt ?? cursor + 60_000
    const segmentEnd = window.resetAt !== null ? Math.min(nextAt, window.resetAt) : nextAt
    if (segmentEnd <= cursor) break
    const hours = (segmentEnd - cursor) / 3_600_000
    const useBeforeChange = ratePerHour * hours
    if (useBeforeChange >= remaining) {
      const at = cursor + (remaining / ratePerHour) * 3_600_000
      if (window.resetAt !== null && at >= window.resetAt) {
        return { at: null, basis: "peak-adjusted", note: "peak-adjusted projection: reset expected before exhaustion" }
      }
      return { at, basis: "peak-adjusted", note: "peak-adjusted projection uses the configured schedule and the observed burn rate" }
    }
    remaining -= useBeforeChange
    cursor = segmentEnd
    if (window.resetAt !== null && cursor >= window.resetAt) {
      return { at: null, basis: "peak-adjusted", note: "peak-adjusted projection: reset expected before exhaustion" }
    }
  }
  return { at: null, basis: "peak-adjusted", note: "peak-adjusted projection: horizon exceeded" }
}
