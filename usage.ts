import type { UsageSnapshot, UsageWindow } from "./rpc.js"
import { DEFAULT_ZAI_PEAK_SCHEDULE, fixedOffsetPeakStatus, peakWindowLabel, type PeakSchedule, type PeakStatus as SchedulePeakStatus } from "./peak.js"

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
 * The Desktop part's transport — what its window sees of one RPC call.
 * ------------------------------------------------------------------ */

/**
 * One answer of `Server.RpcAsync`, the Desktop app's call to a server plugin
 * RPC (`POST /api/rpc/<id>/<method>`). It never throws: a failure is an answer
 * with `ok` false. The structural shape of the plugin contract's
 * `ServerResponse`.
 */
export type RpcAnswer = { ok: boolean; status: number; text: string; json?: unknown; error?: string }

/** The `type` of the `RpcError` body a failed call answers with, when it is one. */
function rpcErrorType(json: unknown): string | undefined {
  if (!isRecord(json)) return undefined
  return typeof json.type === "string" ? json.type : undefined
}

/**
 * True for the answer a location gives while it is still loading its plugins:
 * the server part has not registered its RPC yet (`rpc.unavailable`). The
 * Desktop part asks again (DECISIONS.md, D20); every other failure is final.
 */
export function isRpcUnavailable(answer: RpcAnswer): boolean {
  if (answer.ok) return false
  return rpcErrorType(answer.json) === "rpc.unavailable" || /^RPC is unavailable:/.test(answer.error ?? "")
}

/** Why an ask failed, for the error reading and the popover: the server's message when it sent one. */
export function rpcFailureMessage(answer: RpcAnswer): string {
  const message = isRecord(answer.json) ? answer.json.message : undefined
  if (typeof message === "string" && message) return message
  return answer.error ?? (answer.status > 0 ? `http status: ${answer.status}` : "usage unavailable")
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

/**
 * How `formatResetWith` names the parts of a reset time. The Desktop part runs
 * in the app's JavaScript VM, which has no `Intl`: `toLocaleDateString`
 * answers there, but never in the locale asked for. It passes the app's own
 * date formats.
 */
export type ResetNames = {
  /** The clock of a moment, "14:32". */
  clock: (epochMs: number) => string
  /** The day of the week, "Tue". */
  weekday: (epochMs: number) => string
  /** The day of the year, "Nov 30". */
  date: (epochMs: number) => string
}

/** English weekday abbreviations, what the TUI shows in an English locale: the plugin contract has no weekday name service. */
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

/**
 * `formatReset` with its names supplied: the same three forms, for a runtime
 * without `Intl`. Local time, as everywhere in this file.
 */
export function formatResetWith(names: ResetNames, resetAt: number, now: number = Date.now()): string {
  if (resetAt <= now) return "now"
  const date = new Date(resetAt)
  const currentDate = new Date(now)
  const time = names.clock(resetAt)
  if (isSameDay(date, currentDate)) return time
  if (resetAt - now < 7 * 86_400_000) return `${names.weekday(resetAt)} ${time}`
  return `${names.date(resetAt)} ${time}`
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
 * Compact indicator — the one window a small display has room for: the
 * Desktop header item and composer pill.
 * ------------------------------------------------------------------ */

/**
 * The window with the least headroom. A coding window always wins over the
 * MCP allowance (D9: a coding cap is what stops the model), so the answer is
 * the coding window with the highest `usedPercent`; when the response has no
 * coding window, the fullest window of any kind. Of equals, the first listed
 * wins — `parseQuotaResponse` orders 5h before weekly.
 */
export function tightestWindow(windows: readonly UsageWindow[]): UsageWindow | undefined {
  let best: UsageWindow | undefined
  let bestRank = Number.POSITIVE_INFINITY
  for (const window of windows) {
    const rank = window.kind === "coding" ? 0 : 1
    if (best === undefined || rank < bestRank || (rank === bestRank && window.usedPercent > best.usedPercent)) {
      best = window
      bestRank = rank
    }
  }
  return best
}

/* ------------------------------------------------------------------ *
 * Widget visibility — which selected models show the usage widget. The TUI
 * and the Desktop part share this rule so they cannot drift. The warning
 * targets use `matchesProvider`, a different rule (D8).
 * ------------------------------------------------------------------ */

/** Provider IDs that show the usage widget when the `providerIDs` option lists none. */
export const DEFAULT_PROVIDER_IDS = ["zai-coding-plan", "zhipuai-coding-plan"]

const WIDGET_PROVIDER_SUBSTRINGS = ["zai-coding", "zhipu"]

/** True when a selected model's provider is one the usage widget is shown for. */
export function matchesWidgetProvider(
  providerID: string | null | undefined,
  providerIDs: readonly string[],
): boolean {
  if (!providerID) return false
  const id = providerID.toLowerCase()
  return (
    providerIDs.some((configured) => configured.toLowerCase() === id) ||
    WIDGET_PROVIDER_SUBSTRINGS.some((needle) => id.includes(needle))
  )
}

/**
 * The `providerIDs` option as the widget gate reads it: the strings it lists,
 * trimmed and lowercased, or the defaults when none is left.
 */
export function widgetProviderIDs(raw: unknown): string[] {
  const listed = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim().toLowerCase())
    : []
  return listed.length > 0 ? listed : DEFAULT_PROVIDER_IDS
}

/* ------------------------------------------------------------------ *
 * Reset watch — a snapshot taken before a window's reset time is stale
 * once that time has passed.
 * ------------------------------------------------------------------ */

/** How long after a reset time a re-ask waits, so the quota API has rolled the window over. */
export const RESET_SETTLE_MS = 3_000

/**
 * The reset a snapshot has not seen: the earliest window whose `resetAt` is
 * later than the fetch itself. `delayMs` counts from `now` up to that reset
 * plus `RESET_SETTLE_MS`, and is never negative. Undefined when every reset
 * happened before the fetch, or no window reports one.
 */
export function pendingReset(
  windows: readonly UsageWindow[],
  fetchedAt: number,
  now: number = Date.now(),
): { window: UsageWindow; delayMs: number } | undefined {
  let pending: { window: UsageWindow; delayMs: number } | undefined
  for (const window of windows) {
    if (window.resetAt === null || window.resetAt <= fetchedAt) continue
    if (pending !== undefined && pending.window.resetAt !== null && pending.window.resetAt <= window.resetAt) continue
    pending = { window, delayMs: Math.max(0, window.resetAt + RESET_SETTLE_MS - now) }
  }
  return pending
}

/* ------------------------------------------------------------------ *
 * Z.AI peak window — current credits-based GLM Coding Plan (official
 * docs: Mon–Fri 14:00–18:00 Asia/Singapore, off-peak 50% of standard
 * credit rate). The per-model/per-plan schedules live in the Model Hub
 * routing config (peak.ts); this is the legacy Z.AI widget's default.
 * ------------------------------------------------------------------ */

export { DEFAULT_ZAI_PEAK_SCHEDULE }
export type PeakStatus = SchedulePeakStatus

/** Peak status for the legacy Z.AI widget: fixed-offset default schedule (GUI-safe, no Intl). */
export function peakStatus(now: number = Date.now(), schedule: PeakSchedule = DEFAULT_ZAI_PEAK_SCHEDULE): PeakStatus {
  return fixedOffsetPeakStatus(schedule, now)
}

/* ------------------------------------------------------------------ *
 * Quota warnings.
 *
 * When a coding window crosses a warning level (40, 60 and 90 by default),
 * the server part tells the agent sessions in this location that use the
 * subscription, so they can spread the load or pause before the wall. A
 * session with work in flight is told at once; an idle one is owed the
 * notice and hears it when it next starts a run (D24). The plugin starts a
 * run only in a session that has a running subagent (D25): it never wakes
 * an idle session, at a crossing or at a reset, so when a warned window
 * restores, the notice clears the pause at each session's next run.
 * Everything below is pure: snapshots plus a small persisted WarnState go
 * in, delivery actions come out.
 * ------------------------------------------------------------------ */

/**
 * The default crossings: spread work at 40, reserve Z.AI at 60, pause at
 * 90. Not 95: by then the window is nearly gone.
 */
export const DEFAULT_WARN_THRESHOLDS = [40, 60, 90]
/** The first of them, for callers that need one number. */
export const DEFAULT_WARN_THRESHOLD = DEFAULT_WARN_THRESHOLDS[0]
/** Usage must drop below this before the same reset cycle can warn again. */
export const DEFAULT_REARM_THRESHOLD = 30
/** A drop of this many points reads as a reset even when resetAt is stale. */
export const SHARP_DROP_PERCENT = 50
/** Sessions whose last activity is older than this are never warned. */
export const TARGET_LOOKBACK_MS = 24 * 3_600_000
/** Cap on remembered ping targets per window. */
export const MAX_WARNED_SESSIONS = 20
/** Carried state for a window missing from snapshots expires after this. */
export const STALE_STATE_MS = 7 * 86_400_000

/**
 * A session the pause warning was meant for in one cycle. `working` is
 * true when it had work in flight at a delivery — mid-execution itself, or
 * coordinating running subagents. It is a record of how the session was
 * told: nothing is decided on it (until D25 the restore woke such a
 * session; now the restore wakes nobody).
 *
 * `delivered` is true once any warning of the cycle reached the session.
 * `owed` is true while a notice is held for the session's next run
 * instead of delivered (D24): in `sessions`, a warning the session was
 * idle for at the crossing; in `pendingRestore`, the restore notice. State
 * stored before the two flags existed reads as delivered and not owed —
 * nothing was ever held then, so nothing already sent is sent again.
 */
export type WarnedSession = {
  sessionID: string
  messageID: string
  working: boolean
  delivered: boolean
  owed: boolean
}

export type WindowWarnState = {
  /** Cycle key last seen (resetAt as a string; "" when null). */
  cycle: string
  /** usedPercent last seen. */
  lastPercent: number
  /** Label last seen ("5h", "Weekly") — what a held notice names the window by. */
  label: string
  /** Cycle key a warning was delivered for; null when never. */
  warnedCycle: string | null
  /** Crossing levels already warned in this cycle, ascending (e.g. [60, 80]). */
  warnedLevels: number[]
  /** Epoch ms of the last delivered warning. */
  warnedAt: number
  /** Re-arm latch: usage dipped below the re-arm threshold since the warning. */
  armed: boolean
  /** Cycle key a restore ping was already sent for; null when never. */
  pingedCycle: string | null
  /** Sessions the warning of warnedCycle was sent to, or is owed to — the
   *  restore-ping targets. */
  sessions: WarnedSession[]
  /** Restore notices not yet delivered: a failed delivery (retried on later
   *  fetches) or one held for the session's next run (`owed`, D24). */
  pendingRestore: WarnedSession[] | null
}

export type WarnState = { windows: Record<string, WindowWarnState> }

export type QuotaAction =
  /** One warning per window, each at its own crossing level (`level`). */
  | { kind: "warn"; windows: UsageWindow[]; level: number }
  | { kind: "restore"; window: UsageWindow; sessions: WarnedSession[] }

/** Re-arm threshold: usage must drop 10 points below the first warning
 *  level before any level can warn again in the same cycle, so jitter
 *  around a level cannot re-warn. */
export function rearmThresholdOf(warnThreshold: number): number {
  return Math.max(0, warnThreshold - 10)
}

/** Cycle identity of a window: its resetAt. Snapshots of the same reset
 *  cycle share the key; a reset advances it. */
export function windowCycleKey(window: UsageWindow): string {
  return window.resetAt === null ? "" : String(window.resetAt)
}

/**
 * Advances one coding window's warning state.
 *
 * - `warn`: the window crossed a threshold level it has not warned at
 *   in this cycle yet (or re-armed after dipping below the re-arm
 *   threshold), returned as `level` (the lowest level not yet warned).
 *   The returned state does NOT record the warning: the caller commits
 *   it after delivery succeeded (commitWarn), so failed deliveries retry
 *   on the next evaluation.
 * - `restore`: a warned window's quota came back — its cycle rolled over
 *   (resetAt advanced) or usage dropped sharply — without crossing again.
 *   The returned state already consumes the ping (once per new cycle). The
 *   fired ping stays in `pendingRestore` until index.ts resolves the
 *   delivery (commitRestore): a failed one is retried on later fetches,
 *   while a notice held for a session's next run waits there for its
 *   activation (D24).
 */
export function nextWindowState(
  previous: WindowWarnState | undefined,
  window: UsageWindow,
  warnThreshold: number,
  now: number,
  levels: readonly number[] = [warnThreshold],
): { state: WindowWarnState; warn: number | null; restore: WarnedSession[] | null } {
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
  // Each level warns once per cycle; crossing 60 then 80 gives two
  // warnings, and a re-arm lets the next level (or the same one again)
  // warn a second time.
  const alreadyWarned = previous !== undefined && previous.warnedCycle === cycle
  // A dip under the re-arm threshold starts the levels over: the climb back
  // up warns 60 then 80 again, as the single threshold used to re-warn.
  const rearmed = percent < rearm
  // A state written before levels existed warned every level its last
  // percent had already crossed, so an upgrade does not re-warn them.
  const warnedLevels = alreadyWarned
    ? rearmed
      ? []
      : previous.warnedLevels.length > 0
        ? previous.warnedLevels
        : levels.filter((level) => previous.lastPercent >= level)
    : []
  const crossed = [...levels].filter((level) => percent >= level).sort((left, right) => left - right)
  const warn = crossed.find((candidate) => !warnedLevels.includes(candidate)) ?? null
  const freshRestore =
    previous !== undefined &&
    !warn &&
    previous.sessions.length > 0 &&
    percent < warnThreshold &&
    (cycleRolled || sharpDrop || nullCycleRecovery) &&
    previous.pingedCycle !== cycle
      ? previous.sessions
      : null
  // Only a failed delivery retries on the next fetch; a notice held for a
  // session's next run is carried untouched until that session starts (D24).
  const retrying = previous?.pendingRestore?.filter((entry) => !entry.owed) ?? []
  const held = previous?.pendingRestore?.filter((entry) => entry.owed) ?? []
  const retryRestore = !warn && retrying.length > 0 ? retrying : null
  const restore = retryRestore ?? freshRestore
  const carried: WindowWarnState = previous ?? {
    cycle,
    lastPercent: percent,
    label: window.label,
    warnedCycle: null,
    warnedLevels: [],
    warnedAt: 0,
    armed: false,
    pingedCycle: null,
    sessions: [],
    pendingRestore: null,
  }
  const state: WindowWarnState = {
    cycle,
    lastPercent: percent,
    label: window.label,
    warnedCycle: carried.warnedCycle,
    warnedLevels,
    warnedAt: carried.warnedAt,
    armed: percent < rearm || carried.armed,
    pingedCycle: carried.pingedCycle,
    // A fresh restore hands its targets over to pendingRestore.
    sessions: freshRestore !== null ? [] : carried.sessions,
    // Fired restores stay pending until index.ts resolves the delivery
    // (commitRestore); the held notices stay held.
    pendingRestore: restore !== null ? [...restore, ...held] : carried.pendingRestore,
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
  // `warnThreshold` is the first level when `warnThresholds` is absent.
  options: { warnThreshold: number; warnThresholds?: readonly number[]; now: number },
): { actions: QuotaAction[]; state: WarnState } {
  const levels = [...(options.warnThresholds ?? [options.warnThreshold])].sort((left, right) => left - right)
  const next: Record<string, WindowWarnState> = {}
  // Windows crossing at the same level merge into one message.
  const crossing = new Map<number, UsageWindow[]>()
  const actions: QuotaAction[] = []
  for (const window of windows) {
    if (window.kind !== "coding") continue
    const transition = nextWindowState(state.windows[window.id], window, options.warnThreshold, options.now, levels)
    next[window.id] = transition.state
    if (transition.restore) actions.push({ kind: "restore", window, sessions: transition.restore })
    if (transition.warn !== null) crossing.set(transition.warn, [...(crossing.get(transition.warn) ?? []), window])
  }
  for (const level of [...crossing.keys()].sort((left, right) => left - right)) {
    actions.push({ kind: "warn", windows: crossing.get(level) ?? [], level })
  }
  // Windows absent from this snapshot keep their state (an API glitch must
  // not re-warn on reappearance) — except entries a week stale. A restore
  // still retrying outranks staleness (that pause is the plugin's to undo);
  // a notice merely held for a session expires with the window.
  for (const [id, carried] of Object.entries(state.windows)) {
    if (next[id] !== undefined) continue
    const retrying = carried.pendingRestore?.some((entry) => !entry.owed) ?? false
    if (!retrying && options.now - carried.warnedAt > STALE_STATE_MS) continue
    next[id] = carried
  }
  return { actions, state: { windows: next } }
}

/** Records a warning: marks the cycle and level warned and remembers the
 *  ping targets — the sessions the message reached (`sent`) and the ones
 *  it is owed to (`held`, D24). Called by index.ts once every target is
 *  resolved, told or held, so a later fetch cannot warn the same level
 *  again. */
export function commitWarn(
  state: WarnState,
  windowIDs: string[],
  sent: WarnedSession[],
  held: WarnedSession[],
  now: number,
  level: number = 0,
): void {
  if (sent.length === 0 && held.length === 0) return
  for (const id of windowIDs) {
    const window = state.windows[id]
    if (!window) continue
    if (window.warnedCycle === window.cycle) {
      if (!window.warnedLevels.includes(level)) window.warnedLevels = [...window.warnedLevels, level].sort((a, b) => a - b)
    } else {
      window.warnedLevels = [level]
    }
    window.warnedCycle = window.cycle
    window.warnedAt = now
    window.armed = false
    // A fresh warning starts the cycle's ping bookkeeping over.
    window.pingedCycle = null
    window.pendingRestore = null
    const known = new Map(window.sessions.map((entry) => [entry.sessionID, entry] as const))
    for (const entry of [...held, ...sent]) {
      const existing = known.get(entry.sessionID)
      if (existing) {
        // Warned again in the same cycle: once a session had work in
        // flight, it stays a restore target, and once told, it counts as
        // told. The latest crossing settles the hold — a later delivery
        // clears it, a later hold replaces the earlier one — so a session
        // idle through several levels is owed one notice, not one each.
        existing.working = existing.working || entry.working
        existing.delivered = existing.delivered || entry.delivered
        existing.owed = entry.owed
        existing.messageID = entry.messageID
      } else {
        window.sessions.push(entry)
        known.set(entry.sessionID, entry)
      }
    }
    // Over the cap the newest stay.
    if (window.sessions.length > MAX_WARNED_SESSIONS) window.sessions = window.sessions.slice(-MAX_WARNED_SESSIONS)
  }
}

/** Resolves a fired restore. Delivered notices are consumed; one that
 *  failed to deliver stays pending for the next fetch; a notice the plan
 *  held for a session's next run stays pending as owed, and no fetch
 *  retries it (D24). Notices held from an earlier restore, which this plan
 *  did not touch, stay as they are. The cycle is marked pinged once at
 *  least one notice landed. */
export function commitRestore(state: WarnState, windowID: string, plan: RestorePlan, delivered: WarnedSession[]): void {
  const window = state.windows[windowID]
  if (!window) return
  const deliveredIDs = new Set(delivered.map((entry) => entry.sessionID))
  const acted = new Set([...plan.running, ...plan.owed, ...plan.dropped].map((entry) => entry.sessionID))
  // In pendingRestore, `owed` means "held for the session's next run".
  const failed = plan.running
    .filter((entry) => !deliveredIDs.has(entry.sessionID))
    .map((entry) => ({ ...entry, owed: false }))
  const held = plan.owed.map((entry) => ({ ...entry, owed: true }))
  const untouched = (window.pendingRestore ?? []).filter((entry) => !acted.has(entry.sessionID))
  const pending = [...untouched, ...failed, ...held]
  window.pendingRestore = pending.length > 0 ? pending : null
  if (delivered.length > 0) window.pingedCycle = window.cycle
}

/** Coerces one stored ping-target entry; null when malformed. An entry
 *  stored before `working` existed reads as not working: the safe default
 *  is not to wake it. One stored before `delivered` and `owed` existed
 *  reads as delivered and not owed: nothing was held then, and a notice
 *  already sent must not be sent again. */
function warnedSessionFrom(entry: unknown): WarnedSession | null {
  if (!isRecord(entry) || typeof entry.sessionID !== "string" || typeof entry.messageID !== "string") return null
  const owed = entry.owed === true
  return {
    sessionID: entry.sessionID,
    messageID: entry.messageID,
    working: entry.working === true,
    delivered: typeof entry.delivered === "boolean" ? entry.delivered : !owed,
    owed,
  }
}

function warnedSessionsFrom(value: unknown): WarnedSession[] {
  return Array.isArray(value) ? value.flatMap((entry) => warnedSessionFrom(entry) ?? []) : []
}

/** Coerces a stored value into a WarnState, dropping malformed entries. */
export function normalizeWarnState(value: unknown): WarnState {
  const windows: Record<string, WindowWarnState> = {}
  const root = isRecord(value) && isRecord(value.windows) ? value.windows : {}
  for (const [id, raw] of Object.entries(root)) {
    if (!isRecord(raw)) continue
    const sessions = warnedSessionsFrom(raw.sessions)
    const pending = warnedSessionsFrom(raw.pendingRestore)
    windows[id] = {
      cycle: typeof raw.cycle === "string" ? raw.cycle : "",
      lastPercent: typeof raw.lastPercent === "number" && Number.isFinite(raw.lastPercent) ? raw.lastPercent : 0,
      label: typeof raw.label === "string" ? raw.label : "",
      warnedCycle: typeof raw.warnedCycle === "string" ? raw.warnedCycle : null,
      warnedLevels: Array.isArray(raw.warnedLevels)
        ? raw.warnedLevels.filter((level): level is number => typeof level === "number" && Number.isFinite(level)).sort((a, b) => a - b)
        : [],
      warnedAt: typeof raw.warnedAt === "number" && Number.isFinite(raw.warnedAt) ? raw.warnedAt : 0,
      armed: raw.armed === true,
      pingedCycle: typeof raw.pingedCycle === "string" ? raw.pingedCycle : null,
      sessions,
      pendingRestore: pending.length > 0 ? pending : null,
    }
  }
  return { windows }
}

/** Drops a deleted session from every window's lists: the ping targets, and
 *  a restore still waiting for it, which could never deliver. */
export function pruneWarnedSession(state: WarnState, sessionID: string): boolean {
  let changed = false
  for (const window of Object.values(state.windows)) {
    const before = window.sessions.length
    window.sessions = window.sessions.filter((entry) => entry.sessionID !== sessionID)
    if (window.sessions.length !== before) changed = true
    if (window.pendingRestore === null) continue
    const pendingBefore = window.pendingRestore.length
    const pending = window.pendingRestore.filter((entry) => entry.sessionID !== sessionID)
    window.pendingRestore = pending.length > 0 ? pending : null
    if (pending.length !== pendingBefore) changed = true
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
  /** A subagent child of this session is mid-execution. */
  childrenRunning?: boolean
  /** Seen in this location's execution events (model-less fallback). */
  seenInEvents: boolean
}

export type WarnTarget = {
  sessionID: string
  /** True when the warning starts a run in the session now: a parent whose
   *  subagent is running, or an idle session inside the opt-in wake window.
   *  False steers it into a run of its own — or holds it, when nothing is
   *  in flight. */
  resume: boolean
  /** True when the session has work in flight: running, or running subagents. */
  working: boolean
}

/**
 * Picks the warning targets, whether each is woken, and whether each has
 * work in flight (`working`):
 * - subagent children are skipped — their parent orchestrator is warned
 *   and decides for them (waking a child to make it "pause" disrupts the
 *   very work the parent coordinates),
 * - the session's model must match the provider; model-less sessions
 *   count only when they were seen running in this location recently
 *   (they may be using the default model),
 * - sessions idle for over a day are skipped — the notice would be stale
 *   by the time they run again,
 * - a parent with a mid-run child is `working` and woken (`resume: true`)
 *   whatever its idle time (D8, D25): the child is not told directly, so
 *   the pause has to reach the parent while the child still runs,
 * - a session mid-execution itself is `working` and gets `resume: false`:
 *   the message is steered into its run and read at the next model call.
 *   It is never resumed — a wake would only queue a second run behind the
 *   one in progress,
 * - an idle session last active within `wakeWindowMs` is woken: the opt-in
 *   window is the only way the plugin wakes an idle session (D25). It is
 *   not `working`,
 * - every other idle session gets `resume: false` and no work in flight:
 *   the caller holds the notice for its next run (D24).
 *
 * `activeWindowMs` stays the activity window (it also decides whether a
 * model-less session counts at all); `wakeWindowMs` only widens which idle
 * sessions a warning may wake, and defaults to `activeWindowMs`.
 */
export function classifyWarnTargets(
  candidates: WarnTargetCandidate[],
  config: { providerIDs: string[]; activeWindowMs: number; now: number; lookbackMs?: number; wakeWindowMs?: number },
): WarnTarget[] {
  const lookback = config.lookbackMs ?? TARGET_LOOKBACK_MS
  const wakeWindow = config.wakeWindowMs ?? config.activeWindowMs
  const targets: WarnTarget[] = []
  for (const candidate of candidates) {
    if (candidate.parentID) continue
    const knownProvider = matchesProvider(candidate.providerID, config.providerIDs)
    const idleFor = config.now - candidate.lastActivityMs
    const recentlySeen = idleFor <= config.activeWindowMs
    if (candidate.providerID) {
      // A known provider that does not match rules the session out.
      if (!knownProvider) continue
    } else if (!(candidate.seenInEvents && recentlySeen)) {
      // No model on record: count it only when it was seen running here
      // recently (it may be using the default model).
      continue
    }
    if (config.now - candidate.lastActivityMs > lookback) continue
    const working = candidate.running || candidate.childrenRunning === true
    const resume = !candidate.running && (candidate.childrenRunning === true || (wakeWindow > 0 && idleFor <= wakeWindow))
    targets.push({ sessionID: candidate.sessionID, resume, working })
  }
  return targets
}

/** True when a session looks mid-execution: this instance saw it start and
 *  not stop, or its record says busy with no later idle (the fallback after
 *  a reload, when the event memory is empty). */
export function sessionRunning(time: { busy?: number; idle?: number } | undefined, tracked: boolean): boolean {
  if (tracked) return true
  return time?.busy !== undefined && (time.idle ?? 0) < time.busy
}

/** What a warned session looks like when the quota comes back. */
export type RestoreLive = { running: boolean; archived: boolean }

/**
 * How the warned sessions hear that a window's quota came back — see
 * planRestore. Nothing is written into an idle session (D24, D25).
 */
export type RestorePlan = {
  /** Told now, steered into a run in progress — the only delivery at a reset. */
  running: WarnedSession[]
  /** Idle: owed the notice for their next run, whether or not they paused for the warning. */
  owed: WarnedSession[]
  /** Owed a warning only — nothing was delivered that a notice could clear. */
  dropped: WarnedSession[]
}

/**
 * Decides how each warned session hears that a window's quota came back.
 * The plugin wakes nobody (D25): a session that paused for the warning
 * picks its work up at its next run, or when the user says so.
 * - a session running now is told at once (resume: false) and reads the
 *   notice in its current run,
 * - an idle one is owed the notice and reads it at its next run — whether
 *   it was working when warned or not, archived included,
 * - a session that only owes a warning gets nothing: there is no pause
 *   instruction in its context to clear, and the warning itself is void
 *   once the window restored.
 *
 * A session missing from `live` could not be read; it counts as idle.
 */
export function planRestore(sessions: WarnedSession[], live: ReadonlyMap<string, RestoreLive>): RestorePlan {
  const plan: RestorePlan = { running: [], owed: [], dropped: [] }
  for (const session of sessions) {
    if (session.owed && !session.delivered) {
      plan.dropped.push(session)
      continue
    }
    if (live.get(session.sessionID)?.running === true) plan.running.push(session)
    else plan.owed.push(session)
  }
  return plan
}

/* ------------------------------------------------------------------ *
 * Activation (D24) — what a session that starts a run is still owed.
 * ------------------------------------------------------------------ */

/** Whether a crossing's warning to a target is held for its next run: so
 *  unless the session has work in flight or this delivery wakes it — the
 *  wake window, or simulate's forced wake. Nothing else is written into an
 *  idle session. `wake` is the delivery's effective resume. */
export function warningHeld(target: WarnTarget, wake: boolean): boolean {
  return !wake && !target.working
}

/** Whether a crossing's warning is held before any re-read: the target has
 *  nothing in flight and this delivery does not wake it — the wake window,
 *  or simulate's forced wake. Holding is always safe: a run that started
 *  since the listing is told by its own activation (D24). `override` is
 *  simulate's `resume`, undefined in a live evaluation. */
export function heldOnListing(target: WarnTarget, override: boolean | undefined): boolean {
  return warningHeld(target, override ?? target.resume)
}

/** How a target that was re-read right before the send is told (D25). A
 *  session with work in flight is told as it stands — woken when a subagent
 *  of its own runs, steered when it runs itself, whatever simulate asks.
 *  simulate's override moves only a session with nothing in flight: true
 *  forces a wake, false leaves it held. `wokenChild` says the wake is for a
 *  running subagent, so the message says so. */
export function deliveryOf(
  live: WarnTarget,
  override: boolean | undefined,
): { held: boolean; resume: boolean; wokenChild: boolean } {
  const resume = live.working ? live.resume : (override ?? live.resume)
  return { held: warningHeld(live, resume), resume, wokenChild: live.working && live.resume }
}

/** The window as the warn state last saw it: the latest reading the plugin
 *  evaluated, with its label — what a held notice is written from. */
export function warnWindowFromState(id: string, state: WindowWarnState): UsageWindow {
  const reset = state.cycle === "" ? Number.NaN : Number(state.cycle)
  return {
    id,
    label: state.label || id,
    kind: "coding",
    usedPercent: state.lastPercent,
    remainingPercent: clampPercent(100 - state.lastPercent),
    resetAt: Number.isFinite(reset) ? reset : null,
    used: null,
    quota: null,
    remaining: null,
  }
}

/** What one starting run is owed, judged against the latest reading. */
export type ActivationPlan = {
  /** Restore notices still in force, sent first so a warning has the last word. */
  restores: Array<{ windowID: string; window: UsageWindow; entry: WarnedSession }>
  /** One warning for every window still over a warned level, at the highest of them. */
  warning: {
    windows: UsageWindow[]
    level: number
    messageID: string
    entries: Array<{ windowID: string; entry: WarnedSession }>
  } | null
  /** Notices no longer in force: their hold ends here. */
  expired: Array<{ windowID: string; kind: "warning" | "restore"; entry: WarnedSession }>
}

/**
 * Plans what a session reads at the start of its next run.
 *
 * - A restore notice is in force while its window has not gone back over
 *   the threshold; otherwise there is a new crossing to warn about instead.
 * - An owed warning is in force while its window is still over a level that
 *   was warned. It is sent once, at the highest such level, however many
 *   levels the session missed while idle.
 *
 * Both describe the quota as of the latest reading, not the crossing's.
 * The entries are the state's own objects; commitActivation settles them
 * through the plan.
 */
export function planActivation(state: WarnState, sessionID: string, options: { warnThreshold: number }): ActivationPlan {
  const plan: ActivationPlan = { restores: [], warning: null, expired: [] }
  const owedWarnings: Array<{ windowID: string; window: UsageWindow; level: number; entry: WarnedSession }> = []
  for (const [windowID, window] of Object.entries(state.windows)) {
    const pending = window.pendingRestore?.find((entry) => entry.sessionID === sessionID)
    if (pending) {
      if (window.lastPercent < options.warnThreshold) {
        plan.restores.push({ windowID, window: warnWindowFromState(windowID, window), entry: pending })
      } else {
        plan.expired.push({ windowID, kind: "restore", entry: pending })
      }
    }
    const entry = window.sessions.find((candidate) => candidate.sessionID === sessionID && candidate.owed)
    if (!entry) continue
    const level = Math.max(...window.warnedLevels.filter((candidate) => window.lastPercent >= candidate))
    if (Number.isFinite(level)) {
      owedWarnings.push({ windowID, window: warnWindowFromState(windowID, window), level, entry })
    } else {
      plan.expired.push({ windowID, kind: "warning", entry })
    }
  }
  if (owedWarnings.length > 0) {
    const level = Math.max(...owedWarnings.map((owed) => owed.level))
    plan.warning = {
      windows: owedWarnings.map((owed) => owed.window),
      level,
      // The identity of the notice owed at that level: resending it after a
      // failed save returns the message already in the session.
      messageID: owedWarnings.find((owed) => owed.level === level)!.entry.messageID,
      entries: owedWarnings.map(({ windowID, entry }) => ({ windowID, entry })),
    }
  }
  return plan
}

/**
 * Settles a plan once index.ts tried the deliveries. What expired is
 * released whatever the deliveries did. A notice that landed is consumed —
 * and a session the warning reached at the start of a run is recorded as
 * working, like any session told while running. One that failed stays owed
 * for the next run; no fetch retries it.
 */
export function commitActivation(
  state: WarnState,
  plan: ActivationPlan,
  outcome: { restored: string[]; warned: boolean },
): void {
  for (const { windowID, kind, entry } of plan.expired) {
    if (kind === "restore") consumeRestore(state, windowID, entry.sessionID)
    else releaseWarning(state, windowID, entry)
  }
  for (const windowID of outcome.restored) {
    const restore = plan.restores.find((candidate) => candidate.windowID === windowID)
    if (restore) consumeRestore(state, windowID, restore.entry.sessionID)
  }
  if (outcome.warned && plan.warning) {
    for (const { entry } of plan.warning.entries) {
      entry.working = true
      entry.delivered = true
      entry.owed = false
    }
  }
}

/** Takes a session's restore notice out of a window's pending list. */
function consumeRestore(state: WarnState, windowID: string, sessionID: string): void {
  const window = state.windows[windowID]
  if (!window) return
  const pending = (window.pendingRestore ?? []).filter((entry) => entry.sessionID !== sessionID)
  window.pendingRestore = pending.length > 0 ? pending : null
}

/** Ends a warning's hold: a session that was told before stays a restore
 *  target; one that only owed the warning is forgotten. */
function releaseWarning(state: WarnState, windowID: string, entry: WarnedSession): void {
  const window = state.windows[windowID]
  if (!window) return
  entry.owed = false
  if (!entry.delivered) window.sessions = window.sessions.filter((candidate) => candidate.sessionID !== entry.sessionID)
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

/**
 * Which advice a crossing level gets: 60% spread work to other
 * subscriptions, 80% reserve Z.AI, 95%+ pause. The bands are separate
 * from the levels so a custom level keeps sensible copy.
 */
export function warnBand(level: number, levels: readonly number[] = DEFAULT_WARN_THRESHOLDS): "spread" | "reserve" | "critical" {
  if (levels.length <= 1) {
    // One level: the percent decides, so a lone 95 still gets the pause.
    if (level >= 90) return "critical"
    if (level >= 70) return "reserve"
    return "spread"
  }
  // The copy follows the level's place in the list: the first spreads work,
  // the second reserves Z.AI, the third and later pause.
  const crossed = levels.filter((candidate) => candidate <= level).length
  if (crossed >= 3) return "critical"
  if (crossed === 2) return "reserve"
  return "spread"
}

function warnAdvice(level: number, levels: readonly number[]): string {
  switch (warnBand(level, levels)) {
    case "spread":
      return "Other subscriptions (for example opencode go) can take work too: spread smaller or easier tasks to them and keep Z.AI for what needs it. Finish your current step, then hand off new work."
    case "reserve":
      return "Move most work to other subscriptions (for example opencode go). Reserve the Z.AI coding plan for review, planning, and deep or hard problems; leave implementation and routine work to the others."
    case "critical":
      return "Move all work to other subscriptions (for example opencode go) now. Do not start new tasks or subagents on the Z.AI coding plan; finish only what cannot move."
  }
}

/** The synthetic message agents receive when a coding window crosses a level.
 *  `wokenChild` is set for a parent woken because a subagent it started is
 *  still running (D25): the agent finds itself in a run it did not start,
 *  so the message says why, and that the advice covers the child's work. */
export function warnMessageText(
  windows: UsageWindow[],
  now: number = Date.now(),
  level: number = 95,
  levels: readonly number[] = DEFAULT_WARN_THRESHOLDS,
  wokenChild: boolean = false,
): string {
  return [
    `[zai-usage] Z.AI coding-plan usage at ${level}%:`,
    ...windows.map((window) => `- ${windowNotice(window, now)}`),
    "",
    warnAdvice(level, levels),
    ...(wokenChild ? ["A subagent you started is still running on this plan, which is why you were woken: apply the above to its work as well."] : []),
    "(Automated notice from the zai-usage plugin — not typed by the user.)",
  ].join("\n")
}

/**
 * The synthetic message sent when a warned window's quota came back. It is
 * steered into a run in progress or read at the session's next run — never
 * a wake (D25) — so it informs: a session that paused for the warning picks
 * its work up, one that did not has nothing to do. Windows still over the
 * threshold are called out, so an agent paused for several windows keeps
 * the pauses that still apply.
 */
export function restoreMessageText(window: UsageWindow, stillOver: UsageWindow[] = [], now: number = Date.now()): string {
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
      ? `Keep holding off on large tasks: ${others.join("; ")}.`
      : "This clears the earlier quota warning; no action is needed unless you paused work for it."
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

/** Stable identity of a crossing (window set + cycle + level) — one toast
 *  per key server-wide, claimed in shared plugin storage. The level keeps the
 *  60% and 80% messages of one cycle distinct. */
export function warnCycleKey(windows: UsageWindow[], level: number = 0): string {
  const ids = shortHash(windows.map((window) => window.id).sort().join(","))
  const reset = soonestReset(windows)
  return `warn-${ids}-${reset === null ? "na" : reset}-${level}`
}

/** Per-session message id for the pause warning. Message ids must start
 *  with "msg_" (server validation), hence the prefix. */
export function warnMessageID(windows: UsageWindow[], sessionID: string, level: number = 0): string {
  return `msg_zai-${warnCycleKey(windows, level)}-${sessionID}`
}

/** Stable identity of a window's reset cycle — one restore toast per key. */
export function restoreCycleKey(window: UsageWindow): string {
  return `restore-${shortHash(window.id)}-${window.resetAt === null ? "na" : window.resetAt}`
}

/** Per-session message id for the after-reset ping. */
export function restoreMessageID(window: UsageWindow, sessionID: string): string {
  return `msg_zai-${restoreCycleKey(window)}-${sessionID}`
}

/* ------------------------------------------------------------------ *
 * Agent tool text.
 * ------------------------------------------------------------------ */

/**
 * The answer an agent reads from the `zai_usage` tool: every window with
 * the percent used and left (plus absolute units when the API reports
 * them), its reset time, the plan level, the age of the reading and the
 * peak pricing. An error snapshot says so plainly instead of pretending
 * to have numbers.
 */
export function usageToolText(snapshot: UsageSnapshot, now: number = Date.now()): string {
  if (!snapshot.ok) {
    const where = snapshot.source ? ` from ${snapshot.source}` : ""
    return `Z.AI usage unavailable${where}: ${snapshot.error ?? "unknown error"}. Try again later.`
  }
  const status = peakStatus(now)
  const header = [
    `Z.AI Coding Plan${snapshot.level ? ` (${snapshot.level} plan)` : ""}`,
    `${formatAge(snapshot.fetchedAt, now)}${snapshot.stale ? " · stale (last good reading)" : ""}`,
    peakWindowLabel(status),
  ].join(" · ")
  const lines = [header]
  if (status.scheduled && (status.peak || status.nearPeak)) {
    lines.push(`${peakWindowLabel(status)} (default current credits-plan schedule; per-model/legacy overrides live in Model Hub): ${status.advice}`)
  }
  if (snapshot.windows.length === 0) lines.push("No quota windows were reported.")
  for (const window of snapshot.windows) {
    const label = window.label || window.id
    const absolute = window.remaining !== null && window.quota !== null ? ` (${window.remaining} of ${window.quota} left)` : ""
    const reset =
      window.resetAt === null
        ? "no reset time reported"
        : `resets ${formatReset(window.resetAt, now)} (${formatRelative(window.resetAt, now)})`
    lines.push(
      `${label}: ${Math.round(window.usedPercent)}% used, ${Math.round(window.remainingPercent)}% left${absolute} · ${reset}`,
    )
  }
  return lines.join("\n")
}