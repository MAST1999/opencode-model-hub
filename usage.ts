import type { UsageSnapshot, UsageWindow } from "./rpc.js"

/**
 * Pure helpers for the zai-usage plugin: parsing the (undocumented but
 * stable) Z.AI monitor quota response and formatting values for display.
 *
 * The endpoint always answers HTTP 200 and carries the business status in
 * the JSON body, window semantics come from `unit`/`number` rather than
 * `type`, and fields are frequently missing — every read below is defensive.
 */

/** Unit codes observed in the wild: 1 = day, 3 = hour, 5 = month, 6 = week. */
const UNIT_DAY = 1
const UNIT_HOUR = 3
const UNIT_MONTH = 5
const UNIT_WEEK = 6

const WINDOW_ORDER = ["5h", "weekly", "monthly", "mcp"]

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/**
 * Normalizes a nextResetTime value to epoch milliseconds. Deployments have
 * been seen reporting milliseconds, seconds, and ISO strings; anything below
 * 1e10 is treated as seconds.
 */
export function normalizeResetTime(value: unknown): number | null {
  const numeric = asFiniteNumber(value)
  if (numeric !== null) {
    if (numeric <= 0) return null
    return numeric < 1e10 ? numeric * 1000 : numeric
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

type Classified = { id: string; label: string; kind: UsageWindow["kind"]; explicit: boolean }

/**
 * Maps one raw limit entry onto a display window. `unit`/`number` win over
 * `type`: the same type means different windows across plan generations.
 */
function classify(limit: Record<string, unknown>): Classified | undefined {
  const type = typeof limit.type === "string" ? limit.type : ""
  const unit = asFiniteNumber(limit.unit)
  const number_ = asFiniteNumber(limit.number)

  if (unit === UNIT_HOUR && number_ === 5) return { id: "5h", label: "5h", kind: "coding", explicit: true }
  if (unit === UNIT_WEEK && number_ === 1) return { id: "weekly", label: "Weekly", kind: "coding", explicit: true }
  if (unit === UNIT_DAY && number_ === 7) return { id: "weekly", label: "Weekly", kind: "coding", explicit: true }
  // TIME_LIMIT entries carry the MCP tool allowance (search-prime, web-reader,
  // zread, ...) in usageDetails on current plans.
  if (type === "TIME_LIMIT") return { id: "mcp", label: "MCP", kind: "mcp", explicit: true }
  if (unit === UNIT_MONTH && number_ === 1) return { id: "monthly", label: "Monthly", kind: "other", explicit: true }
  if (unit === UNIT_HOUR && number_ && number_ > 0)
    return { id: `${number_}h`, label: `${number_}h`, kind: "coding", explicit: true }
  if (unit === UNIT_DAY && number_ && number_ > 0)
    return { id: `${number_}d`, label: `${number_}d`, kind: "coding", explicit: true }
  // Legacy percentage-only responses: credit/token windows without unit info.
  // The first becomes the short (5h) window, the second the weekly one.
  if (type === "CREDIT_LIMIT" || type === "TOKENS_LIMIT" || type === "TIME_LIMIT")
    return { id: "fallback", label: "", kind: "coding", explicit: false }
  return undefined
}

function toWindow(limit: Record<string, unknown>, classified: Classified): UsageWindow {
  let usedPercent = asFiniteNumber(limit.percentage)
  const quota = asFiniteNumber(limit.usage)
  const used = asFiniteNumber(limit.currentValue)
  if (usedPercent === null && quota !== null && used !== null && quota > 0) {
    usedPercent = (used / quota) * 100
  }
  usedPercent = clampPercent(usedPercent ?? 0)
  return {
    id: classified.id,
    label: classified.label,
    kind: classified.kind,
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    resetAt: normalizeResetTime(limit.nextResetTime),
    used,
    quota,
    remaining: asFiniteNumber(limit.remaining),
  }
}

/**
 * Converts a monitor quota response body into the windows + level the UI
 * renders. Windows are de-duplicated (explicit classifications win over
 * fallbacks) and ordered: 5h, weekly, monthly, mcp, then anything else.
 */
export function parseQuotaResponse(payload: unknown): { level: string; windows: UsageWindow[] } {
  const body = isRecord(payload) ? payload : {}
  const data = isRecord(body.data) ? body.data : {}
  const level = typeof data.level === "string" || typeof data.level === "number" ? String(data.level) : ""
  const rawLimits = Array.isArray(data.limits) ? data.limits.filter(isRecord) : []

  const byId = new Map<string, UsageWindow>()
  const fallbacks: Array<{ limit: Record<string, unknown>; classified: Classified }> = []
  for (const limit of rawLimits) {
    const classified = classify(limit)
    if (!classified) continue
    if (!classified.explicit) {
      fallbacks.push({ limit, classified })
      continue
    }
    const existing = byId.get(classified.id)
    if (!existing) byId.set(classified.id, toWindow(limit, classified))
  }
  for (const id of ["5h", "weekly"]) {
    if (byId.has(id) || fallbacks.length === 0) continue
    const next = fallbacks.shift()!
    const labeled: Classified = { ...next.classified, id, label: id === "5h" ? "5h" : "Weekly" }
    byId.set(id, toWindow(next.limit, labeled))
  }

  const windows = [...byId.values()].sort((left, right) => {
    const leftIndex = WINDOW_ORDER.indexOf(left.id)
    const rightIndex = WINDOW_ORDER.indexOf(right.id)
    if (leftIndex !== -1 || rightIndex !== -1) {
      return (leftIndex === -1 ? WINDOW_ORDER.length : leftIndex) - (rightIndex === -1 ? WINDOW_ORDER.length : rightIndex)
    }
    return left.label.localeCompare(right.label)
  })
  return { level, windows }
}

/** True when the body signals an authentication/authorization failure. */
export function isAuthFailure(payload: unknown): boolean {
  const body = isRecord(payload) ? payload : {}
  const code = asFiniteNumber(body.code)
  const message = typeof body.msg === "string" ? body.msg : typeof body.error === "string" ? body.error : ""
  return code === 401 || code === 1000 || /auth|token|unauthor|身份验证/i.test(message)
}

/** Extracts the business error message from an error envelope. */
export function quotaErrorMessage(payload: unknown): string {
  const body = isRecord(payload) ? payload : {}
  const message = typeof body.msg === "string" ? body.msg : typeof body.error === "string" ? body.error : ""
  const code = asFiniteNumber(body.code)
  if (message) return code !== null ? `${message} (code ${code})` : message
  return code !== null ? `request failed (code ${code})` : "unexpected response"
}

/** True when the body reports success (HTTP status is always 200). */
export function isQuotaSuccess(payload: unknown): boolean {
  const body = isRecord(payload) ? payload : {}
  if (body.success === true) return true
  const code = asFiniteNumber(body.code)
  return code === 200 || code === 0
}

export function errorSnapshot(error: string, fetchedAt: number, source: string): UsageSnapshot {
  return { ok: false, level: "", windows: [], error, fetchedAt, source }
}

/* ------------------------------------------------------------------ *
 * Display formatting — all timestamps render in the system timezone.
 * ------------------------------------------------------------------ */

function pad(value: number): string {
  return String(value).padStart(2, "0")
}

/** Local-time HH:MM, e.g. "14:32". */
export function formatClock(epochMs: number): string {
  const date = new Date(epochMs)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function isSameDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate()
  )
}

/**
 * Reset time in the system timezone: "14:32" today, "Tue 14:32" within a
 * week, "Nov 30 14:32" beyond that.
 */
export function formatReset(resetAt: number, now: number = Date.now()): string {
  if (resetAt <= now) return "now"
  const date = new Date(resetAt)
  const currentDate = new Date(now)
  const time = formatClock(resetAt)
  if (isSameDay(date, currentDate)) return time
  if (resetAt - now < 7 * 86_400_000) {
    const weekday = date.toLocaleDateString(undefined, { weekday: "short" })
    return `${weekday} ${time}`
  }
  const month = date.toLocaleDateString(undefined, { month: "short" })
  return `${month} ${date.getDate()} ${time}`
}

/** Compact relative age for "refreshed" hints, e.g. "2m ago". */
export function formatAge(epochMs: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - epochMs) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  return `${hours}h ago`
}

/** A `cells`-wide usage bar of the remaining share, e.g. "██████░░░░". */
export function formatBar(remainingPercent: number, cells: number = 10): string {
  const remaining = clampPercent(remainingPercent) / 100
  const filled = Math.round(remaining * cells)
  return "█".repeat(Math.max(0, Math.min(cells, filled))) + "░".repeat(Math.max(0, cells - filled))
}

/** Pick a theme color key from the remaining share. */
export function remainingTone(remainingPercent: number): "success" | "warning" | "error" {
  if (remainingPercent >= 50) return "success"
  if (remainingPercent >= 25) return "warning"
  return "error"
}

/* ------------------------------------------------------------------ *
 * Peak hours — Z.AI defines them in Singapore Standard Time (UTC+8),
 * so they are computed with a fixed offset, independent of the system
 * timezone. Off-peak model usage is billed at half the credit rate.
 * ------------------------------------------------------------------ */

const SGT_OFFSET_MS = 8 * 3_600_000

export type PeakStatus = {
  peak: boolean
  /** Short display label with the billing multiplier. */
  label: string
}

/** True during Mon–Fri 14:00–18:00 SGT (14:00 inclusive, 18:00 exclusive). */
export function peakStatus(now: number = Date.now()): PeakStatus {
  const beijing = new Date(now + SGT_OFFSET_MS)
  const day = beijing.getUTCDay() // 0 = Sunday … 6 = Saturday
  const hour = beijing.getUTCHours()
  const peak = day >= 1 && day <= 5 && hour >= 14 && hour < 18
  return { peak, label: peak ? "peak 1×" : "off-peak 0.5×" }
}

/* ------------------------------------------------------------------ *
 * Quota warnings.
 *
 * When a coding window crosses the warn threshold (default 95%), the
 * server part warns every agent session in this location that uses the
 * subscription, so they can finish their step and pause before the wall.
 * When a warned window resets, a short "quota restored" ping lets paused
 * agents continue autonomously. Everything below is pure: snapshots plus
 * a small persisted WarnState go in, delivery actions come out.
 * ------------------------------------------------------------------ */

export const DEFAULT_WARN_THRESHOLD = 95
/** Usage must drop below this before the same reset cycle can warn again. */
export const DEFAULT_REARM_THRESHOLD = 90
/** A drop of this many points reads as a reset even when resetAt is stale. */
export const SHARP_DROP_PERCENT = 50
/** Sessions whose last activity is older than this are never warned. */
export const TARGET_LOOKBACK_MS = 24 * 3_600_000
/** Cap on remembered ping targets per window. */
export const MAX_WARNED_SESSIONS = 20
/** Carried state for a window missing from snapshots expires after this. */
export const STALE_STATE_MS = 7 * 86_400_000

export type WarnedSession = { sessionID: string; messageID: string }

export type WindowWarnState = {
  /** Cycle key last seen (resetAt as a string; "" when null). */
  cycle: string
  /** usedPercent last seen. */
  lastPercent: number
  /** Cycle key a warning was delivered for; null when never. */
  warnedCycle: string | null
  /** Epoch ms of the last delivered warning. */
  warnedAt: number
  /** Re-arm latch: usage dipped below the re-arm threshold since the warning. */
  armed: boolean
  /** Cycle key a restore ping was already sent for; null when never. */
  pingedCycle: string | null
  /** Sessions warned for warnedCycle — the restore-ping targets. */
  sessions: WarnedSession[]
  /** A restore that fired but was not (fully) delivered — retried. */
  pendingRestore: WarnedSession[] | null
}

export type WarnState = { windows: Record<string, WindowWarnState> }

export type QuotaAction =
  | { kind: "warn"; windows: UsageWindow[] }
  | { kind: "restore"; window: UsageWindow; sessions: WarnedSession[] }

/** Re-arm threshold: the hysteresis band is [rearm, warn). Below the
 *  default the band stays 5 points wide, so a warnThreshold of 40 re-arms
 *  under 35 and jitter around the threshold cannot re-warn. */
export function rearmThresholdOf(warnThreshold: number): number {
  return warnThreshold > DEFAULT_REARM_THRESHOLD ? DEFAULT_REARM_THRESHOLD : Math.max(0, warnThreshold - 5)
}

/** Cycle identity of a window: its resetAt. Snapshots of the same reset
 *  cycle share the key; a reset advances it. */
export function windowCycleKey(window: UsageWindow): string {
  return window.resetAt === null ? "" : String(window.resetAt)
}

/**
 * Advances one coding window's warning state.
 *
 * - `warn`: the window crossed the threshold and this cycle has not been
 *   warned yet (or re-armed after dipping below the re-arm threshold).
 *   The returned state does NOT record the warning — the caller commits
 *   it after delivery succeeded (commitWarn), so failed deliveries retry
 *   on the next evaluation.
 * - `restore`: a warned window's quota came back — its cycle rolled over
 *   (resetAt advanced) or usage dropped sharply — without crossing again.
 *   The returned state already consumes the ping (once per new cycle);
 *   a failed ping is not retried, the cycle has moved on.
 */
export function nextWindowState(
  previous: WindowWarnState | undefined,
  window: UsageWindow,
  warnThreshold: number,
  now: number,
): { state: WindowWarnState; warn: boolean; restore: WarnedSession[] | null } {
  const cycle = windowCycleKey(window)
  const percent = window.usedPercent
  const rearm = rearmThresholdOf(warnThreshold)
  const cycleRolled = previous !== undefined && previous.cycle !== cycle
  // A sharp drop only reads as a reset once the warned cycle's reset time
  // has passed — a transient low reading before it must not un-pause agents.
  const pastReset = previous === undefined || previous.cycle === "" || now >= Number(previous.cycle)
  const sharpDrop = previous !== undefined && percent <= previous.lastPercent - SHARP_DROP_PERCENT && pastReset
  // Windows without a reset time have no cycle to roll: the dip below the
  // re-arm threshold is the recovery signal.
  const nullCycleRecovery = previous !== undefined && previous.cycle === "" && previous.armed && percent < rearm
  const alreadyWarned = previous?.warnedCycle === cycle
  const warn = percent >= warnThreshold && (!alreadyWarned || previous?.armed === true)
  const freshRestore =
    previous !== undefined &&
    !warn &&
    previous.sessions.length > 0 &&
    percent < warnThreshold &&
    (cycleRolled || sharpDrop || nullCycleRecovery) &&
    previous.pingedCycle !== cycle
      ? previous.sessions
      : null
  const retryRestore = !warn && previous?.pendingRestore && previous.pendingRestore.length > 0 ? previous.pendingRestore : null
  const restore = retryRestore ?? freshRestore
  const carried: WindowWarnState = previous ?? {
    cycle,
    lastPercent: percent,
    warnedCycle: null,
    warnedAt: 0,
    armed: false,
    pingedCycle: null,
    sessions: [],
    pendingRestore: null,
  }
  const state: WindowWarnState = {
    cycle,
    lastPercent: percent,
    warnedCycle: carried.warnedCycle,
    warnedAt: carried.warnedAt,
    armed: percent < rearm || carried.armed,
    pingedCycle: carried.pingedCycle,
    sessions: restore !== null ? [] : carried.sessions,
    // Fired restores stay pending until index.ts resolves the delivery
    // (commitRestore); undelivered sessions are retried on later fetches.
    pendingRestore: restore !== null ? restore : carried.pendingRestore,
  }
  return { state, warn, restore }
}

/**
 * Evaluates a parsed snapshot's coding windows against the warn state.
 * MCP and other windows never trigger the pause-warning. Windows crossing
 * together merge into ONE warn action (one message per session). Restore
 * actions come first, so a session that gets both ends on the pause
 * instruction.
 */
export function evaluateQuota(
  windows: UsageWindow[],
  state: WarnState,
  options: { warnThreshold: number; now: number },
): { actions: QuotaAction[]; state: WarnState } {
  const next: Record<string, WindowWarnState> = {}
  const crossing: UsageWindow[] = []
  const actions: QuotaAction[] = []
  for (const window of windows) {
    if (window.kind !== "coding") continue
    const transition = nextWindowState(state.windows[window.id], window, options.warnThreshold, options.now)
    next[window.id] = transition.state
    if (transition.restore) actions.push({ kind: "restore", window, sessions: transition.restore })
    if (transition.warn) crossing.push(window)
  }
  if (crossing.length > 0) actions.push({ kind: "warn", windows: crossing })
  // Windows absent from this snapshot keep their state (an API glitch must
  // not re-warn on reappearance) — except entries a week stale.
  for (const [id, carried] of Object.entries(state.windows)) {
    if (next[id] !== undefined) continue
    if (carried.pendingRestore === null && options.now - carried.warnedAt > STALE_STATE_MS) continue
    next[id] = carried
  }
  return { actions, state: { windows: next } }
}

/** Records a delivered warning: marks the cycle warned and remembers the
 *  ping targets. Called by index.ts after the synthetic messages landed. */
export function commitWarn(state: WarnState, windowIDs: string[], delivered: WarnedSession[], now: number): void {
  if (delivered.length === 0) return
  for (const id of windowIDs) {
    const window = state.windows[id]
    if (!window) continue
    window.warnedCycle = window.cycle
    window.warnedAt = now
    window.armed = false
    // A fresh warning starts the cycle's ping bookkeeping over.
    window.pingedCycle = null
    window.pendingRestore = null
    const known = new Set(window.sessions.map((entry) => entry.sessionID))
    for (const entry of delivered) {
      if (!known.has(entry.sessionID)) window.sessions.push(entry)
    }
    if (window.sessions.length > MAX_WARNED_SESSIONS) window.sessions = window.sessions.slice(-MAX_WARNED_SESSIONS)
  }
}

/** Resolves a fired restore: delivered pings are consumed, undelivered
 *  sessions stay pending for retry. The cycle is marked pinged once at
 *  least one ping landed. */
export function commitRestore(
  state: WarnState,
  windowID: string,
  fired: WarnedSession[],
  delivered: WarnedSession[],
): void {
  const window = state.windows[windowID]
  if (!window) return
  const deliveredIDs = new Set(delivered.map((entry) => entry.sessionID))
  const undelivered = fired.filter((entry) => !deliveredIDs.has(entry.sessionID))
  window.pendingRestore = undelivered.length > 0 ? undelivered : null
  if (delivered.length > 0) window.pingedCycle = window.cycle
}

/** Coerces a stored value into a WarnState, dropping malformed entries. */
export function normalizeWarnState(value: unknown): WarnState {
  const windows: Record<string, WindowWarnState> = {}
  const root = isRecord(value) && isRecord(value.windows) ? value.windows : {}
  for (const [id, raw] of Object.entries(root)) {
    if (!isRecord(raw)) continue
    const sessions: WarnedSession[] = Array.isArray(raw.sessions)
      ? raw.sessions.flatMap((entry) => {
          if (!isRecord(entry) || typeof entry.sessionID !== "string" || typeof entry.messageID !== "string") return []
          return [{ sessionID: entry.sessionID, messageID: entry.messageID }]
        })
      : []
    const pending = Array.isArray(raw.pendingRestore)
      ? raw.pendingRestore.flatMap((entry) => {
          if (!isRecord(entry) || typeof entry.sessionID !== "string" || typeof entry.messageID !== "string") return []
          return [{ sessionID: entry.sessionID, messageID: entry.messageID }]
        })
      : []
    windows[id] = {
      cycle: typeof raw.cycle === "string" ? raw.cycle : "",
      lastPercent: typeof raw.lastPercent === "number" && Number.isFinite(raw.lastPercent) ? raw.lastPercent : 0,
      warnedCycle: typeof raw.warnedCycle === "string" ? raw.warnedCycle : null,
      warnedAt: typeof raw.warnedAt === "number" && Number.isFinite(raw.warnedAt) ? raw.warnedAt : 0,
      armed: raw.armed === true,
      pingedCycle: typeof raw.pingedCycle === "string" ? raw.pingedCycle : null,
      sessions,
      pendingRestore: pending.length > 0 ? pending : null,
    }
  }
  return { windows }
}

/** Drops a deleted session from every window's ping-target list. */
export function pruneWarnedSession(state: WarnState, sessionID: string): boolean {
  let changed = false
  for (const window of Object.values(state.windows)) {
    const before = window.sessions.length
    window.sessions = window.sessions.filter((entry) => entry.sessionID !== sessionID)
    if (window.sessions.length !== before) changed = true
  }
  return changed
}

/* ------------------------------------------------------------------ *
 * Warning targets.
 * ------------------------------------------------------------------ */

const PROVIDER_SUBSTRINGS = ["zai-coding", "coding-plan"]

/** True when a session model's providerID belongs to the Z.AI coding plan family. */
export function matchesProvider(providerID: string | null | undefined, providerIDs: string[]): boolean {
  if (!providerID) return false
  const id = providerID.toLowerCase()
  if (providerIDs.some((configured) => configured.toLowerCase() === id)) return true
  return PROVIDER_SUBSTRINGS.some((needle) => id.includes(needle))
}

export type WarnTargetCandidate = {
  sessionID: string
  /** Set for subagent child sessions — skipped, their parent decides for them. */
  parentID: string | null
  /** providerID of the session's model, when the record carries one. */
  providerID: string | null
  /** Last execution/message activity, epoch ms. */
  lastActivityMs: number
  /** Currently mid-execution (started without a terminal event). */
  running: boolean
  /** Seen in this location's execution events (model-less fallback). */
  seenInEvents: boolean
}

export type WarnTarget = { sessionID: string; resume: boolean }

/**
 * Picks the warning targets and their wake mode:
 * - subagent children are skipped — their parent orchestrator is warned
 *   and decides for them (waking a child to make it "pause" disrupts the
 *   very work the parent coordinates),
 * - the session's model must match the provider; model-less sessions
 *   count only when they were seen running in this location recently
 *   (they may be using the default model),
 * - sessions idle for over a day are skipped — the notice would be stale
 *   by the time they run again,
 * - sessions mid-execution get `resume: false`: the message is parked and
 *   read at the next model call (or next turn), costing nothing now,
 * - sessions active within `activeWindowMs` get `resume: true`: the agent
 *   wakes, acknowledges, pauses and tells the user,
 * - stale idle sessions get `resume: false`: parked until their next turn.
 */
export function classifyWarnTargets(
  candidates: WarnTargetCandidate[],
  config: { providerIDs: string[]; activeWindowMs: number; now: number; lookbackMs?: number },
): WarnTarget[] {
  const lookback = config.lookbackMs ?? TARGET_LOOKBACK_MS
  const targets: WarnTarget[] = []
  for (const candidate of candidates) {
    if (candidate.parentID) continue
    const knownProvider = matchesProvider(candidate.providerID, config.providerIDs)
    const recentlySeen = config.now - candidate.lastActivityMs <= config.activeWindowMs
    if (candidate.providerID) {
      // A known provider that does not match rules the session out.
      if (!knownProvider) continue
    } else if (!(candidate.seenInEvents && recentlySeen)) {
      // No model on record: count it only when it was seen running here
      // recently (it may be using the default model).
      continue
    }
    if (config.now - candidate.lastActivityMs > lookback) continue
    const resume = !candidate.running && recentlySeen
    targets.push({ sessionID: candidate.sessionID, resume })
  }
  return targets
}

/* ------------------------------------------------------------------ *
 * Warning copy — reset times in the local timezone, plus relative age.
 * ------------------------------------------------------------------ */

/** Compact relative time until a reset, e.g. "in 2h 10m". */
export function formatRelative(resetAt: number, now: number = Date.now()): string {
  const diff = resetAt - now
  if (diff <= 0) return "now"
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return "in <1m"
  if (minutes < 60) return `in ${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  if (hours < 48) return remMinutes > 0 ? `in ${hours}h ${remMinutes}m` : `in ${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`
}

function windowNotice(window: UsageWindow, now: number): string {
  const label = window.label || window.id
  const percent = Math.round(window.usedPercent)
  if (window.resetAt === null) return `${label} window: ${percent}% used (no reset time reported)`
  return `${label} window: ${percent}% used, resets ${formatReset(window.resetAt, now)} — ${formatRelative(window.resetAt, now)}`
}

/** The synthetic message agents receive when a coding window crosses the threshold. */
export function warnMessageText(windows: UsageWindow[], now: number = Date.now()): string {
  return [
    "[zai-usage] Z.AI coding-plan quota nearly exhausted:",
    ...windows.map((window) => `- ${windowNotice(window, now)}`),
    "",
    "Finish your current step, then pause: do not start new subagents or large tasks until the reset. Continue your work after the reset.",
    "(Automated notice from the zai-usage plugin — not typed by the user.)",
  ].join("\n")
}

/** The synthetic message sent when a warned window's quota came back.
 *  Windows still over the threshold are called out, so an agent paused for
 *  several windows keeps the pauses that still apply. */
export function restoreMessageText(
  window: UsageWindow,
  stillOver: UsageWindow[] = [],
  now: number = Date.now(),
): string {
  const label = window.label || window.id
  const percent = Math.round(window.usedPercent)
  const others = stillOver
    .filter((other) => other.id !== window.id)
    .map(
      (other) =>
        `the ${other.label || other.id} window is still ${Math.round(other.usedPercent)}% used${
          other.resetAt === null ? "" : ` (resets ${formatReset(other.resetAt, now)})`
        }`,
    )
  const closing =
    others.length > 0
      ? `Keep pausing for ${others.join("; ")} until their resets.`
      : "Continue working where you paused."
  return [
    `[zai-usage] Quota restored: the ${label} window reset — now ${percent}% used. ${closing}`,
    "(Automated notice from the zai-usage plugin — not typed by the user.)",
  ].join("\n")
}

/** Short transcript label shown in place of the full warning text. */
export function warnDescription(windows: UsageWindow[]): string {
  const parts = windows.map((window) => `${window.label || window.id} ${Math.round(window.usedPercent)}%`)
  return `[zai-usage] quota warning: ${parts.join(", ")}`
}

/** Short transcript label for the after-reset ping. */
export function restoreDescription(window: UsageWindow): string {
  return `[zai-usage] quota restored: ${window.label || window.id} ${Math.round(window.usedPercent)}%`
}

/** TUI toast copy for a crossing: "5h window 96% used — resets 16:47". */
export function warnToast(windows: UsageWindow[], now: number = Date.now()): { title: string; message: string } {
  const message = windows
    .map((window) => {
      const label = window.label || window.id
      const reset = window.resetAt === null ? "reset unknown" : `resets ${formatReset(window.resetAt, now)}`
      return `${label} window ${Math.round(window.usedPercent)}% used — ${reset}`
    })
    .join("; ")
  return { title: "Z.AI quota", message }
}

/** TUI toast copy for a restore: "5h window restored: 3% used". */
export function restoreToast(window: UsageWindow, stillOver: UsageWindow[] = []): { title: string; message: string } {
  const label = window.label || window.id
  const others = stillOver
    .filter((other) => other.id !== window.id)
    .map((other) => `${other.label || other.id} still ${Math.round(other.usedPercent)}%`)
  const suffix = others.length > 0 ? ` — ${others.join(", ")}` : ""
  return { title: "Z.AI quota", message: `${label} window restored: ${Math.round(window.usedPercent)}% used${suffix}` }
}

/* ------------------------------------------------------------------ *
 * Deterministic message IDs. Resending the same id within a session is
 * idempotent (the original message comes back); ids must be per-session,
 * reusing one in another session fails with 409.
 * ------------------------------------------------------------------ */

/** FNV-1a in base36 — short, stable, dependency-free. */
export function shortHash(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/** Earliest reset among the crossing windows — the one agents wait for. */
function soonestReset(windows: UsageWindow[]): number | null {
  const resets = windows.map((window) => window.resetAt).filter((reset): reset is number => reset !== null)
  return resets.length > 0 ? Math.min(...resets) : null
}

/** Stable identity of a crossing (window set + cycle) — one toast per key
 *  server-wide, claimed in shared plugin storage. */
export function warnCycleKey(windows: UsageWindow[]): string {
  const ids = shortHash(windows.map((window) => window.id).sort().join(","))
  const reset = soonestReset(windows)
  return `warn-${ids}-${reset === null ? "na" : reset}`
}

/** Per-session message id for the pause warning. Message ids must start
 *  with "msg_" (server validation), hence the prefix. */
export function warnMessageID(windows: UsageWindow[], sessionID: string): string {
  return `msg_zai-${warnCycleKey(windows)}-${sessionID}`
}

/** Stable identity of a window's reset cycle — one restore toast per key. */
export function restoreCycleKey(window: UsageWindow): string {
  return `restore-${shortHash(window.id)}-${window.resetAt === null ? "na" : window.resetAt}`
}

/** Per-session message id for the after-reset ping. */
export function restoreMessageID(window: UsageWindow, sessionID: string): string {
  return `msg_zai-${restoreCycleKey(window)}-${sessionID}`
}