import {
  formatRate,
  hasRequiredWindows,
  paceMarker,
  ringGlyph,
  ringWindows,
  subscriptionsForModel,
  type ModelIdentity,
  type ModelSubscriptionOptions,
  type Pace,
} from "./hubDisplay.js"
import type { HubSnapshot, HubWindow, PeakSummary, SubscriptionSnapshot } from "./rpc.js"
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
  /** True when the weekly window is reported at zero remaining or hard-limited. */
  weeklyExhausted: boolean
  /** True when the 5h window exists but is hidden because the weekly window is exhausted. */
  shortSuppressed: boolean
  /** True when the 5h window should be shown (present and not suppressed). */
  shortVisible: boolean
  /** Why the 5h value/ring is absent: suppressed by exhausted weekly, or genuinely not reported. */
  shortHiddenReason: "suppressed" | "unavailable" | null
  weeklyLabel: string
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
  /** Compact peak cue, e.g. "peak" or "peak soon"; empty when none applies. */
  peakBadge: string
  /** Whether the current peak status applies to all models for this subscription. */
  peakSummary?: PeakSummary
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

/** Compact peak badge for dashboard labels; unknown schedules stay unlabelled. */
export function peakBadge(peak: PeakSummary | undefined): string {
  if (!peak) return ""
  if (peak.status === "peak") return "peak"
  if (peak.status === "near-peak") return "peak soon"
  if (peak.status === "mixed") return "peak varies"
  return ""
}

/** Concise peak hover lines; unknown is explicitly not called off-peak. */
function peakHoverLines(sub: SubscriptionSnapshot): string[] {
  const peak = sub.peak
  if (!peak) return []
  const lines: string[] = []
  if (peak.status === "mixed") {
    lines.push("Peak: varies by model")
    for (const model of peak.models) {
      const next = model.nextChangeInMinutes !== null ? ` · next change in ${model.nextChangeInMinutes}m` : ""
      lines.push(`${model.model.split("/").pop()}: ${model.phase === "unknown" ? "no confirmed schedule" : model.label}${next}`)
    }
    return lines
  }
  const next = peak.nextChangeInMinutes !== null ? ` · next change in ${peak.nextChangeInMinutes}m` : ""
  lines.push(`Peak: ${peak.status === "unknown" ? "no confirmed schedule (not assumed off-peak)" : peak.label}${next}`)
  if (peak.status === "peak" || peak.status === "near-peak") lines.push(peak.advice)
  return lines
}

/** Hover details: countdowns, plain pace and concise rates; no ISO or tool text. */
export function hoverDetail(sub: SubscriptionSnapshot, now: number): string {
  const lines = [sub.name]
  const { outer, inner } = ringWindows(sub.windows)
  const weeklyExhausted = outer !== null && (outer.limited || outer.remainingPercent <= 0)
  const shortSuppressed = inner !== null && weeklyExhausted
  for (const window of sub.windows) {
    if (window.displayOnly || window.kind === "mcp" || (sub.id === "zai" && window.id === "monthly")) continue
    if (shortSuppressed && inner !== null && window.id === inner.id && window.kind === inner.kind) continue
    const effective = window.effectiveRemainingPercent
    const suffix =
      effective !== undefined && effective !== null && window.peakMultiplier !== null && window.peakMultiplier !== undefined && window.peakMultiplier > 1
        ? ` · effective ${Math.round(effective)}% at ${window.peakMultiplier}× burn`
        : ""
    const pace = weeklyExhausted && outer !== null && window.id === outer.id && window.kind === outer.kind ? "limited" : window.pace
    lines.push(`${window.label || window.id} ${pct(window.limited ? 0 : window.remainingPercent)} · ${countdown(window.resetAt, now)} · ${paceWords(pace)}${suffix}`)
  }
  if (shortSuppressed) lines.push("5h hidden while weekly is exhausted")
  lines.push(...peakHoverLines(sub))
  const binding = sub.windows.filter((w) => !w.displayOnly && w.kind === "coding").sort((a, b) => a.remainingPercent - b.remainingPercent)[0]
  if (binding) {
    const rates = rateHoverLine(binding, now)
    if (rates) lines.push(rates)
  }
  if (sub.windows.some((w) => !w.displayOnly && w.rollingUncertainty)) lines.push("5h rolling window, estimate only")
  const applicability = sub.windowApplicability
  if (applicability && applicability.notApplicable.includes("5h")) lines.push("5h not applicable on this weekly-only quota")
  else if (applicability && applicability.notReported.length > 0) lines.push(`Not reported: ${applicability.notReported.join(", ")} (not confirmed non-applicable)`)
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
  const weeklyExhausted = outer !== null && (outer.limited || outer.remainingPercent <= 0)
  const shortSuppressed = inner !== null && weeklyExhausted
  const shortVisible = inner !== null && !weeklyExhausted
  const shortHiddenReason: DisplayCard["shortHiddenReason"] = shortVisible ? null : shortSuppressed ? "suppressed" : "unavailable"
  const weeklyPace: Pace = weeklyExhausted ? "limited" : outer?.pace ?? "unknown"
  const weeklyGlyph = outer ? ringGlyph(weeklyRemaining) : "·"
  const shortGlyph = inner ? ringGlyph(shortRemaining) : "·"
  const rings =
    outer && inner && shortVisible
      ? `${weeklyGlyph}${shortGlyph}${paceMarker(inner.pace)}`
      : outer && shortSuppressed
        ? `${weeklyGlyph}${paceMarker(weeklyPace)}`
        : outer && !inner
          ? `${weeklyGlyph}·${paceMarker(weeklyPace)}`
          : !outer && inner
            ? `·${shortGlyph}${paceMarker(inner.pace)}`
            : `${weeklyGlyph}${shortGlyph}${paceMarker(inner?.pace ?? outer?.pace ?? "unknown")}`
  const monthly = sub.windows.find((window) => window.id === "monthly" && !window.displayOnly)
  const monthlyTone = toneFor(monthly ? (monthly.limited ? 0 : monthly.remainingPercent) : null, monthly?.limited === true)
  return {
    id: sub.id,
    name: sub.name,
    weeklyRemaining,
    shortRemaining,
    weeklyPresent: outer !== null,
    shortPresent: inner !== null,
    weeklyExhausted,
    shortSuppressed,
    shortVisible,
    shortHiddenReason,
    weeklyLabel: outer?.label || "Weekly",
    shortLabel: inner?.label || "5h",
    weeklyCue: outer ? paceCue(weeklyPace) : "—",
    shortCue: inner ? paceCue(inner.pace) : "—",
    weeklyPace,
    shortPace: inner?.pace ?? "unknown",
    rings,
    monthlyShort: monthly && sub.id === "go" ? `Monthly ${pct(monthly.limited ? 0 : monthly.remainingPercent)}` : null,
    monthlyRemaining: monthly && sub.id === "go" ? (monthly.limited ? 0 : monthly.remainingPercent) : null,
    monthlyTone,
    stale: sub.stale,
    partial: !hasRequiredWindows(sub),
    ageText: sub.stale ? `${formatAge(sub.fetchedAt, now)} · last reading` : "",
    hover: hoverDetail(sub, now),
    tone: toneFor(
      Math.min(outer ? weeklyRemaining : 100, shortVisible && inner ? shortRemaining : 100),
      weeklyExhausted || outer?.limited === true || (shortVisible && inner?.limited === true),
    ),
    peakBadge: peakBadge(sub.peak),
    ...(sub.peak ? { peakSummary: sub.peak } : {}),
  }
}

/** Last good cards (including stale) get rings; Z.AI, Go, GPT and Claude. */
export function hubCards(snapshot: HubSnapshot | null, now: number): DisplayCard[] {
  if (!snapshot) return []
  const cards: DisplayCard[] = []
  for (const id of ["zai", "go", "gpt", "claude"]) {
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
    if (sub.id !== "gpt" && sub.id !== "zai" && sub.id !== "go" && sub.id !== "claude") continue
    if (sub.status === "ok" && (ringWindows(sub.windows).outer || ringWindows(sub.windows).inner)) continue
    const transient = /temporarily|stale/.test(sub.error ?? "")
    const suffix = transient ? "temporarily unavailable" : "unavailable"
    if (sub.id === "gpt") {
      lines.push({
        text: `GPT quota ${suffix}`,
        tooltip: transient
          ? "Could not load ChatGPT / Codex quota right now; try again after the cooldown"
          : "Check that Codex CLI is installed and signed in with ChatGPT",
      })
    } else if (sub.id === "claude") {
      lines.push({
        text: `Claude quota ${suffix}`,
        tooltip: transient
          ? "Claude Code statusLine reading is stale or unavailable; Claude models fall back to explicit unknown quota"
          : "Enable claudeUsage for this folder and configure the opt-in Claude Code statusLine bridge",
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

/** Short subscription label shared by compact views. */
export function cardShortName(card: DisplayCard): string {
  return card.id === "zai" ? "Z.AI" : card.id === "go" ? "Go" : card.id === "gpt" ? "GPT" : card.id === "claude" ? "Claude" : card.name
}

/** Compact header/pill summary, no raw backend text. */
export function hubPillText(snapshot: HubSnapshot | null, now: number): string {
  if (snapshot === null) return "Loading…"
  const cards = hubCards(snapshot, now)
  if (cards.length === 0) return "Quota unavailable"
  return cards
    .map((card) => {
      const short = cardShortName(card)
      const values = [
        card.weeklyPresent ? card.weeklyRemaining : null,
        card.shortVisible ? card.shortRemaining : null,
        card.monthlyRemaining,
      ].filter((value): value is number => value !== null)
      return `${short} ${Math.round(Math.min(...values, 100))}%${card.peakBadge ? ` (${card.peakBadge})` : ""}`
    })
    .join(" · ")
}

export type FocusReason = "focused" | "loading" | "unmapped" | "excluded" | "unavailable" | "no-reading"

export type HubFocus = {
  reason: FocusReason
  card: DisplayCard | null
  /** Subscriptions mapped to the active model, in priority order. */
  subscriptionIDs: string[]
  neutral: boolean
}

/** Why the indicator is neutral; plain wording, never a different family's numbers. */
export function neutralReasonText(reason: FocusReason): string {
  switch (reason) {
    case "loading":
      return "loading usage…"
    case "excluded":
      return "current model subscription excluded by policy"
    case "unavailable":
      return "current model quota unavailable"
    case "no-reading":
      return "no quota window for current model"
    default:
      return "no subscription mapped to current model"
  }
}

/**
 * Pick the subscription card for the active chat model. Only mapped
 * subscriptions are considered; an unmapped/excluded/unreadable model gets a
 * neutral Model Hub focus, never another subscription to fill the gap.
 */
export function hubFocus(
  snapshot: HubSnapshot | null,
  now: number,
  model: ModelIdentity | null | undefined,
  options: ModelSubscriptionOptions = {},
): HubFocus {
  const subscriptionIDs = subscriptionsForModel(model, options)
  if (subscriptionIDs.length === 0) {
    return { reason: "unmapped", card: null, subscriptionIDs, neutral: true }
  }
  if (snapshot === null) {
    return { reason: "loading", card: null, subscriptionIDs, neutral: true }
  }
  const cards = hubCards(snapshot, now)
  for (const id of subscriptionIDs) {
    const card = cards.find((candidate) => candidate.id === id)
    if (card) return { reason: "focused", card, subscriptionIDs, neutral: false }
  }
  let excluded = false
  let readable = false
  for (const id of subscriptionIDs) {
    const sub = snapshot.subscriptions.find((candidate) => candidate.id === id)
    if (!sub) continue
    if (/excluded/i.test(sub.error ?? "")) excluded = true
    if (sub.status === "ok" && (sub.windows ?? []).length > 0) readable = true
  }
  const reason: FocusReason = excluded ? "excluded" : readable ? "no-reading" : "unavailable"
  return { reason, card: null, subscriptionIDs, neutral: true }
}

/** The tightest usable visible window of a card, e.g. "Weekly 0%" or "5h 51%". */
export function focusSummary(card: DisplayCard): string {
  const candidates: Array<{ label: string; value: number }> = []
  if (card.weeklyPresent) candidates.push({ label: card.weeklyLabel, value: card.weeklyRemaining })
  if (card.shortVisible) candidates.push({ label: card.shortLabel, value: card.shortRemaining })
  if (candidates.length === 0) {
    return card.monthlyRemaining !== null ? `Monthly ${Math.round(card.monthlyRemaining)}%` : "quota unavailable"
  }
  const tightest = candidates.reduce((best, next) => (next.value < best.value ? next : best))
  return `${tightest.label} ${Math.round(tightest.value)}%`
}

/** Compact pill text for the focused subscription only (never other families). */
export function focusedPillText(card: DisplayCard): string {
  const values = [
    card.weeklyPresent ? card.weeklyRemaining : null,
    card.shortVisible ? card.shortRemaining : null,
    card.monthlyRemaining,
  ].filter((value): value is number => value !== null)
  const value = values.length > 0 ? Math.round(Math.min(...values, 100)) : 0
  return `${cardShortName(card)} ${value}%${card.peakBadge ? ` (${card.peakBadge})` : ""}`
}

export type { HubWindow }