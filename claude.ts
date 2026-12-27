import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { UsageWindow } from "./rpc.js"

/**
 * Claude Code usage via the official statusLine JSON contract.
 *
 * Claude Code invokes the configured statusLine command with a JSON document
 * on stdin that may include rate_limits.five_hour and rate_limits.seven_day
 * ({ used_percentage, resets_at }). The bridge extracts ONLY those quota
 * fields into a small local state file; it never reads credentials/keychain,
 * never calls private endpoints, never logs stdin, and never changes Claude
 * settings. The OpenCode plugin reads that state only for folders whose
 * routing config explicitly enables claudeUsage and whose effective provider
 * policy allows claude-agent.
 */

export const CLAUDE_USAGE_STATE_VERSION = 1
export const CLAUDE_USAGE_STATE_FILE = "claude-usage.json"
export const CLAUDE_USAGE_MAX_AGE_MS = 15 * 60_000
export const CLAUDE_USAGE_SOURCE = "Claude Code statusLine bridge"

export type ClaudeUsageWindow = {
  /** Percent consumed, 0..100, from statusLine rate_limits. */
  usedPercent: number
  /** Reset time as Unix epoch milliseconds (converted from resets_at seconds). */
  resetAt: number
}

export type ClaudeUsageState = {
  version: 1
  /** Wall-clock time when the bridge captured the statusLine input (ms). */
  capturedAt: number
  windows: {
    fiveHour?: ClaudeUsageWindow
    sevenDay?: ClaudeUsageWindow
  }
}

export type ClaudeUsageReading =
  | { ok: true; windows: UsageWindow[]; capturedAt: number }
  | { ok: false; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

export function claudeUsageStateDirectory(): string {
  const xdg = process.env.XDG_STATE_HOME
  const base = xdg && xdg.trim() ? join(xdg, "opencode") : join(homedir(), ".local", "state", "opencode")
  return join(base, "zai-usage")
}

export function claudeUsageStatePath(): string {
  return join(claudeUsageStateDirectory(), CLAUDE_USAGE_STATE_FILE)
}

function extractWindow(raw: unknown): ClaudeUsageWindow | undefined {
  if (!isRecord(raw)) return undefined
  const used = finiteNumber(raw.used_percentage)
  const resetsAtSeconds = finiteNumber(raw.resets_at)
  if (used === null || resetsAtSeconds === null || resetsAtSeconds <= 0) return undefined
  const resetAt = resetsAtSeconds * 1000
  if (!Number.isFinite(resetAt) || resetAt <= 0) return undefined
  return { usedPercent: clampPercent(used), resetAt }
}

/**
 * Extracts only the two supported rate-limit windows from a statusLine JSON
 * document. All other fields (workspace paths, session IDs, transcripts,
 * model names, cost, context) are discarded immediately.
 */
export function extractClaudeQuota(input: unknown, capturedAt: number = Date.now()): ClaudeUsageState | undefined {
  if (!isRecord(input) || !Number.isFinite(capturedAt) || capturedAt <= 0) return undefined
  const rateLimits = input.rate_limits
  if (!isRecord(rateLimits)) return undefined
  const fiveHour = extractWindow(rateLimits.five_hour)
  const sevenDay = extractWindow(rateLimits.seven_day)
  if (!fiveHour && !sevenDay) return undefined
  return {
    version: CLAUDE_USAGE_STATE_VERSION,
    capturedAt,
    windows: {
      ...(fiveHour ? { fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : {}),
    },
  }
}

function sanitizeState(raw: unknown): ClaudeUsageState | undefined {
  if (!isRecord(raw) || raw.version !== CLAUDE_USAGE_STATE_VERSION) return undefined
  const capturedAt = finiteNumber(raw.capturedAt)
  if (capturedAt === null || capturedAt <= 0) return undefined
  const windowsRaw = isRecord(raw.windows) ? raw.windows : undefined
  if (!windowsRaw) return undefined
  const parse = (value: unknown): ClaudeUsageWindow | undefined => {
    if (!isRecord(value)) return undefined
    const used = finiteNumber(value.usedPercent)
    const resetAt = finiteNumber(value.resetAt)
    if (used === null || resetAt === null || resetAt <= 0) return undefined
    return { usedPercent: clampPercent(used), resetAt }
  }
  const fiveHour = parse(windowsRaw.fiveHour)
  const sevenDay = parse(windowsRaw.sevenDay)
  if (!fiveHour && !sevenDay) return undefined
  return {
    version: CLAUDE_USAGE_STATE_VERSION,
    capturedAt,
    windows: {
      ...(fiveHour ? { fiveHour } : {}),
      ...(sevenDay ? { sevenDay } : {}),
    },
  }
}

/** Atomically writes only sanitized quota fields with owner-only permissions. */
export async function writeClaudeUsageState(state: ClaudeUsageState, path: string = claudeUsageStatePath()): Promise<void> {
  const clean = sanitizeState(state)
  if (!clean) throw new Error("invalid Claude usage state")
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(clean), { encoding: "utf8", mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

/** Reads and validates the sanitized quota state; any error returns undefined. */
export async function readClaudeUsageState(path: string = claudeUsageStatePath()): Promise<ClaudeUsageState | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size <= 0 || info.size > 64 * 1024) return undefined
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    return sanitizeState(parsed)
  } catch {
    return undefined
  }
}

/** Turns a sanitized state into hub windows, rejecting stale/future/reset-past readings. */
export function claudeReadingFromState(
  state: ClaudeUsageState | undefined,
  now: number = Date.now(),
  maxAgeMs: number = CLAUDE_USAGE_MAX_AGE_MS,
): ClaudeUsageReading {
  if (!state) return { ok: false, error: "Claude usage unavailable (statusLine bridge has not reported a reading)" }
  const age = now - state.capturedAt
  if (!Number.isFinite(age) || age < -60_000) return { ok: false, error: "Claude usage reading timestamp is in the future" }
  if (age > maxAgeMs) {
    const minutes = Math.max(1, Math.round(maxAgeMs / 60_000))
    return { ok: false, error: `Claude usage reading is stale (older than ${minutes}m)` }
  }
  const windows: UsageWindow[] = []
  const add = (window: ClaudeUsageWindow | undefined, id: string, label: string) => {
    if (!window) return
    // A reset already in the past means this statusLine value belongs to an
    // ended window; do not show or count it as current.
    if (window.resetAt <= now) return
    const usedPercent = clampPercent(window.usedPercent)
    const remainingPercent = clampPercent(100 - usedPercent)
    windows.push({
      id,
      label,
      kind: "coding",
      usedPercent,
      remainingPercent,
      resetAt: window.resetAt,
      used: null,
      quota: null,
      remaining: null,
      limited: usedPercent >= 100,
    })
  }
  add(state.windows.fiveHour, "5h", "5h")
  add(state.windows.sevenDay, "weekly", "Weekly")
  if (windows.length === 0) {
    return { ok: false, error: "Claude usage reading has no current rate-limit window (incomplete or reset passed)" }
  }
  return { ok: true, windows, capturedAt: state.capturedAt }
}

export async function readClaudeUsageReading(
  path: string = claudeUsageStatePath(),
  now: number = Date.now(),
  maxAgeMs: number = CLAUDE_USAGE_MAX_AGE_MS,
): Promise<ClaudeUsageReading> {
  return claudeReadingFromState(await readClaudeUsageState(path), now, maxAgeMs)
}

/** Concise status-line text safe to print (used percentages only). */
export function formatClaudeStatusLine(state: ClaudeUsageState | undefined): string {
  if (!state) return ""
  const parts: string[] = []
  if (state.windows.fiveHour) parts.push(`5h ${Math.round(state.windows.fiveHour.usedPercent)}% used`)
  if (state.windows.sevenDay) parts.push(`7d ${Math.round(state.windows.sevenDay.usedPercent)}% used`)
  return parts.length > 0 ? `Claude ${parts.join(" · ")}` : ""
}
