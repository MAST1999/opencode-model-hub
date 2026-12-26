import type { UsageSnapshot, UsageWindow } from "../../rpc.js"
import { type ResetNames, WEEKDAYS, formatAge, formatResetWith, remainingTone } from "../../usage.js"

/**
 * View helpers of the Desktop part, the Rune window half in `gui/`: pure
 * functions over a reading. They need nothing from the app at run time, so
 * `bun test` covers them beside the rules they share with the TUI.
 */

/**
 * Reset times in the app's own clock and date formats, as `I18n.Date` writes
 * them. Weekdays are English: the plugin contract has no weekday name service
 * (`WEEKDAYS` in usage.ts).
 */
export function hostResetNames(date: (epochMs: number, style: "time" | "monthDay") => string): ResetNames {
  return {
    clock: (epochMs) => date(epochMs, "time"),
    weekday: (epochMs) => WEEKDAYS[new Date(epochMs).getDay()],
    date: (epochMs) => date(epochMs, "monthDay"),
  }
}

/** A rounded percent, "86". */
export function percent(usedPercent: number): string {
  return String(Math.round(usedPercent))
}

/** The app's tones are success | warning | danger; the plugin's third one is error. */
export type Tone = "success" | "warning" | "danger"

/** The tone of a window by what is left of it, as the TUI's colors are (D1). */
export function toneOf(window: UsageWindow): Tone {
  const tone = remainingTone(window.remainingPercent)
  return tone === "error" ? "danger" : tone
}

/** The app's status color of a tone, for the ring and the bars. */
export function toneColor(tone: Tone): "status-success" | "status-warning" | "status-danger" {
  if (tone === "warning") return "status-warning"
  return tone === "danger" ? "status-danger" : "status-success"
}

/** When a window resets; the item's compact form, the pill and the popover show it. */
export function resetText(names: ResetNames, window: UsageWindow, now: number): string {
  return window.resetAt === null ? "no reset time" : formatResetWith(names, window.resetAt, now)
}

/**
 * Every window on one line, for the item's accessible name and the command's
 * toast: "5h 86% used, resets 14:32 · Weekly 41% used, resets Tue 09:00".
 */
export function summarize(snapshot: UsageSnapshot, names: ResetNames, now: number): string {
  if (!snapshot.ok) return snapshot.error ?? "usage unavailable"
  return snapshot.windows.length > 0
    ? snapshot.windows
        .map(
          (window) =>
            `${window.label} ${percent(window.usedPercent)}% used${
              window.resetAt !== null ? `, resets ${formatResetWith(names, window.resetAt, now)}` : ""
            }`,
        )
        .join(" · ")
    : "no quota windows reported"
}

/** How old a good reading is, or that a new one is on its way; nothing without a reading to show. */
export function readingAge(snapshot: UsageSnapshot | null, refreshing: boolean, now: number): string | undefined {
  if (snapshot === null || !snapshot.ok) return undefined
  return refreshing ? "refreshing…" : formatAge(snapshot.fetchedAt, now)
}