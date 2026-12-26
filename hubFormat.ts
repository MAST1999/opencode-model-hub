import {
  formatRate,
  hasRequiredWindows,
  paceMarker,
  ringGlyph,
  ringWindows,
  type HubSnapshot,
  type Pace,
} from "./hub.js"
import type { HubWindow, SubscriptionSnapshot } from "./rpc.js"
import { formatAge } from "./usage.js"

/**
 * Compact, human-friendly presentation rules shared by the Desktop and TUI
 * Model Hub. Pure and fixture-testable: no raw ISO timestamps, backend terms,
 * historic error codes or fabricated freshness for unsupported providers.
 */

export type Tone = "success" | "warning" | "danger"

export type DisplayCard = {
  id: string
  name: string
  weeklyRemaining: number
  shortRemaining: number
  /** False when the source did not report that window (never a real 0%). */
  weeklyPresent: boolean
  shortPresent: boolean
  shortLabel: string
  /** Single-word pace cue, paired with tone rather than color alone. */
  weeklyCue: string
  shortCue: string
  weeklyPace: Pace
  shortPace: Pace
  /** Two ring glyphs + pace marker for the TUI and compact surfaces. */
  rings: string
  /** Short Go monthly line, e.g. "Monthly 11% left"; null for Z.AI. */
  monthlyShort: string | null
  monthlyRemaining: number | null
  monthlyTone: Tone
  /** True when this card is the last good reading kept after a failed refresh. */
  stale: boolean
  partial: boolean
  /** Muted age shown only for a stale card. */
  ageText: string
  /** Hover text: countdowns, plain pace and concise rate/projection notes. */
  hover: string
  tone: Tone
}

export type UnavailableLine = { text: string; tooltip: string }

/** Short local countdown, e.g. "in 5h 12m", "in 3d 8h", "under 1m". */
export function countdown(resetAt: number | null, now: number): string {
  if (resetAt === null || !Number.isFinite(resetAt)) return "Reset time unknown"
  const diff = resetAt - now
  if (diff <= 0) return "Reset soon"
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return "under 1m"
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return `in ${days}d${hours > 0 ? ` ${hours}h` : ""}`
  if (hours > 0) return `in ${hours}h${mins > 0 ? ` ${mins}m` : ""}`
  return `in ${mins}m`
}

/** One-word pace cue for a compact row, paired with color. */
export function paceCue(pace: Pace): string {
  switch (pace) {
    case "ahead":
      return "Faster"
    case "under":
      return "Slower"
    case "even":
      return "Even"
    case "limited":
      return "Limit"
    case "idle":
      return "Fresh"
    default:
      return "—"
  }
}

/** Plain wording for hover details. */
export function paceWords(pace: Pace): string {
  switch (pace) {
    case "ahead":
      return "faster than time"
    case "under":
      return "slower than time"
    case "even":
      return "even pace"
    case "limited":
      return "limit reached"
    case "idle":
      return "just started"
    default:
      return "pace unavailable"
  }
}

/** Tone from what is left, always paired with a word. */
export function toneFor(remaining: number | null, limited: boolean = false): Tone {
  if (limited || remaining === null || remaining < 25) return "danger"
  if (remaining < 50) return "warning"
  return "success"
}

export function toneColor(tone: Tone): "status-success" | "status-warning" | "status-danger" {
  return tone === "danger" ? "status-danger" : tone === "warning" ? "status-warning" : "status-success"
}

function pct(value: number): string {
  return `${Math.round(value)}% left`
}

/** Concise rates, projection and rolling uncertainty for hover only. */
function rateHoverLine(window: HubWindow, now: number): string | null {
  const parts: string[] = []
  const recent = formatRate(window.recentRatePerHour)
  const sustainable = formatRate(window.sustainableRatePerHour)
  if (recent !== null) parts.push(`recent ${recent}`)
  if (sustainable !== null) parts.push(`sustainable ${sustainable}`)
  if (window.projectedExhaustAt !== null) {
    parts.push(`projected ${countdown(window.projectedExhaustAt, now)} (${window.projectionConfidence})`)
  }
  if (window.rollingUncertainty) parts.push("rolling window, estimate only")
  return parts.length > 0 ? parts.join(" · ") : null
}

/** Hover details: countdowns, plain pace and concise rates; no ISO or tool text. */
export function hoverDetail(sub: SubscriptionSnapshot, now: number): string {
  const lines = [sub.name]
  for (const window of sub.windows) {
    if (window.displayOnly || window.kind === "mcp" || (sub.id === "zai" && window.id === "monthly")) continue
    lines.push(`${window.label || window.id} ${pct(window.limited ? 0 : window.remainingPercent)} · ${countdown(window.resetAt, now)} · ${paceWords(window.pace)}`)
  }
  const binding = sub.windows.filter((w) => !w.displayOnly && w.kind === "coding").sort((a, b) => a.remainingPercent - b.remainingPercent)[0]
  if (binding) {
    const rates = rateHoverLine(binding, now)
    if (rates) lines.push(rates)
  }
  if (sub.windows.some((w) => !w.displayOnly && w.rollingUncertainty)) lines.push("5h rolling window, estimate only")
  if (!hasRequiredWindows(sub)) lines.push("Partial quota: some windows were not reported")
  return lines.join("\n")
}

function cardFor(sub: SubscriptionSnapshot, now: number): DisplayCard | null {
  // Show partial/single-window sources honestly without fabricating missing
  // windows; routing health still treats incomplete sets as unknown.
  if (sub.status !== "ok") return null
  const { outer, inner } = ringWindows(sub.windows)
  if (!outer && !inner) return null
  const weeklyRemaining = outer ? (outer.limited ? 0 : outer.remainingPercent) : 0
  const shortRemaining = inner ? (inner.limited ? 0 : inner.remainingPercent) : 0
  const monthly = sub.windows.find((window) => window.id === "monthly" && !window.displayOnly)
  const monthlyTone = toneFor(monthly ? (monthly.limited ? 0 : monthly.remainingPercent) : null, monthly?.limited === true)
  return {
    id: sub.id,
    name: sub.name,
    weeklyRemaining,
    shortRemaining,
    weeklyPresent: outer !== null,
    shortPresent: inner !== null,
    shortLabel: inner?.label || "5h",
    weeklyCue: outer ? paceCue(outer.pace) : "—",
    shortCue: inner ? paceCue(inner.pace) : "—",
    weeklyPace: outer?.pace ?? "unknown",
    shortPace: inner?.pace ?? "unknown",
    rings: `${outer && weeklyRemaining !== null ? ringGlyph(weeklyRemaining) : "·"}${inner && shortRemaining !== null ? ringGlyph(shortRemaining) : "·"}${paceMarker(inner?.pace ?? outer?.pace ?? "unknown")}`,
    monthlyShort: monthly && sub.id === "go" ? `Monthly ${pct(monthly.limited ? 0 : monthly.remainingPercent)}` : null,
    monthlyRemaining: monthly && sub.id === "go" ? (monthly.limited ? 0 : monthly.remainingPercent) : null,
    monthlyTone,
    stale: sub.stale,
    partial: !hasRequiredWindows(sub),
    ageText: sub.stale ? `${formatAge(sub.fetchedAt, now)} · last reading` : "",
    hover: hoverDetail(sub, now),
    tone: toneFor(Math.min(outer ? weeklyRemaining : 100, inner ? shortRemaining : 100), outer?.limited === true || inner?.limited === true),
  }
}

/** Last good cards (including stale) get rings; Z.AI and Go lead. */
export function hubCards(snapshot: HubSnapshot | null, now: number): DisplayCard[] {
  if (!snapshot) return []
  const cards: DisplayCard[] = []
  for (const id of ["zai", "go", "gpt"]) {
    const sub = snapshot.subscriptions.find((candidate) => candidate.id === id)
    const card = sub ? cardFor(sub, now) : null
    if (card) cards.push(card)
  }
  return cards
}

/** One quiet line for subscriptions with no usable reading; Gemini is never shown. */
export function unavailableLines(snapshot: HubSnapshot | null): UnavailableLine[] {
  if (!snapshot) return []
  const lines: UnavailableLine[] = []
  for (const sub of snapshot.subscriptions) {
    if (sub.id !== "gpt" && sub.id !== "zai" && sub.id !== "go") continue
    if (sub.status === "ok" && (ringWindows(sub.windows).outer || ringWindows(sub.windows).inner)) continue
    const transient = /temporarily/.test(sub.error ?? "")
    const suffix = transient ? "temporarily unavailable" : "unavailable"
    if (sub.id === "gpt") {
      lines.push({
        text: `GPT quota ${suffix}`,
        tooltip: transient
          ? "Could not load ChatGPT / Codex quota right now; try again after the cooldown"
          : "Check that Codex CLI is installed and signed in with ChatGPT",
      })
    } else {
      lines.push({
        text: `${sub.id === "go" ? "Go" : "Z.AI"} quota ${suffix}`,
        tooltip: transient ? "Could not load quota right now; try again after the cooldown" : "No current quota reading",
      })
    }
  }
  return lines
}

/** Loading, last reading and no-reading are distinct; never fabricated freshness. */
export function hubHeaderText(snapshot: HubSnapshot | null, now: number): string {
  if (snapshot === null) return "Model Hub · Loading…"
  const cards = hubCards(snapshot, now)
  const useful = snapshot.subscriptions.filter((sub) => sub.status === "ok" && sub.fetchedAt > 0)
  if (useful.length === 0) return "Model Hub · No quota reading"
  const newest = Math.max(...useful.map((sub) => sub.fetchedAt))
  const suffix = cards.length > 0 && cards.every((card) => card.stale) ? " · last reading" : ""
  return `Model Hub · ${formatAge(newest, now)}${suffix}`
}

/** Compact header/pill summary, no raw backend text. */
export function hubPillText(snapshot: HubSnapshot | null, now: number): string {
  if (snapshot === null) return "Loading…"
  const cards = hubCards(snapshot, now)
  if (cards.length === 0) return "Quota unavailable"
  return cards
    .map((card) => {
      const short = card.name === "Z.AI Coding Plan" ? "Z.AI" : card.name === "OpenCode Go" ? "Go" : "GPT"
      const values = [
        card.weeklyPresent ? card.weeklyRemaining : null,
        card.shortPresent ? card.shortRemaining : null,
        card.monthlyRemaining,
      ].filter((value): value is number => value !== null)
      return `${short} ${Math.round(Math.min(...values, 100))}%`
    })
    .join(" · ")
}

export type { HubWindow }