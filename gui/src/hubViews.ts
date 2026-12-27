import type { HubSnapshot } from "../../rpc.js"
import type { ModelIdentity, SubscriptionMapping } from "../../hubDisplay.js"
import {
  type DisplayCard,
  type HubFocus,
  focusSummary,
  focusedPillText,
  hubCards,
  hubFocus,
  hubHeaderText,
  neutralReasonText,
  toneColor as hubToneColor,
  unavailableLines,
} from "../../hubFormat.js"
import type { Ask, UsageModel } from "./model.js"

/**
 * Compact Model Hub views for OpenCode Desktop 2.6+.
 * Rings, centered name, 5h/weekly remaining, tiny pace cue and short Go
 * monthly line. The header/pill indicator follows the active chat model's
 * subscription; an unmapped, excluded or unreadable model gets a neutral
 * Model Hub indicator. Countdowns, rates and projection live on hover only.
 * Loading, unavailable, stale and cooldown states are distinct; no paragraphs,
 * raw ISO timestamps, backend wording or repeated errors (D20).
 */

const CARD = { w: 400, maxW: 400, radius: 12, border: "border-weak", fill: "surface-1", shadow: "floating" } satisfies UiBoxProps
const TITLE = { size: 13, weight: "semibold", color: "text-chrome" } satisfies UiTextProps
const SUBTITLE = { size: 11, color: "text-weaker" } satisfies UiTextProps
const NAME = { size: 12, weight: "medium", color: "text-chrome", textAlign: "center", noWrap: true } satisfies UiTextProps
const LABEL = { size: 12, color: "text-muted", noWrap: true } satisfies UiTextProps

export type HubHeaderInput = {
  key: string
  compact: boolean
  open: () => void
  /** Active chat model metadata; omitted means unknown/unmapped (neutral indicator). */
  model?: ModelIdentity | null
  providerIDs?: unknown
  mapping?: SubscriptionMapping
  /** Pre-resolved focus (used by tests and memoized renders). */
  focus?: HubFocus
}

/** True while there is anything to show in the popover (incl. loading and neutral). */
export function hasHubToShow(_hub: HubSnapshot | null): boolean {
  return true
}

export function resolveHubFocus(
  hub: HubSnapshot | null,
  now: number,
  options: { model?: ModelIdentity | null; providerIDs?: unknown; mapping?: SubscriptionMapping; focus?: HubFocus },
): HubFocus {
  return options.focus ?? hubFocus(hub, now, options.model, { providerIDs: options.providerIDs, mapping: options.mapping })
}

// The compact renderer measures strokes in local ring units.
const WEEK = "status-info"
const SHORT = "status-success"
function rings(ui: UiLibrary, card: DisplayCard, size: number): UiNode {
  const inner = Math.round(size * 0.34) * 2
  const inset = (size - inner) / 2
  return ui.box({ w: size, h: size, opacity: card.stale ? 0.55 : 1 }, [
    ...(card.weeklyPresent ? [ui.progressCircle({ size, strokeWidth: 1.05, percentage: card.weeklyRemaining, progress: WEEK, track: "surface-3" })] : []),
    // Weekly exhausted: no inner ring at all (not an unavailable/empty ring).
    ...(card.shortVisible ? [ui.progressCircle({
      size: inner, strokeWidth: 1.45, percentage: card.shortRemaining, progress: SHORT,
      track: "surface-3", pin: { left: inset, top: inset },
    })] : []),
  ])
}

function amount(ui: UiLibrary, value: number | null, pace?: DisplayCard["weeklyPace"]): UiNode {
  const urgent = pace === "limited" || (value !== null && value < 25)
  return ui.text(value === null ? "—" : `${Math.round(value)}%${pace === "ahead" ? " ↑" : ""}`, {
    size: 13, tabular: true, weight: "medium", textAlign: "center", h: 20,
    color: urgent ? "status-danger" : value === null ? "text-weaker" : "text-chrome",
  })
}

/** The 5h cell: blank when deliberately suppressed, "—" when genuinely absent. */
function shortAmount(ui: UiLibrary, card: DisplayCard): UiNode {
  if (card.shortSuppressed) {
    return ui.text("", { size: 13, tabular: true, h: 20, textAlign: "center" })
  }
  return amount(ui, card.shortVisible ? card.shortRemaining : null, card.shortPace)
}

function comparison(ui: UiLibrary, cards: DisplayCard[], narrow: boolean): UiNode {
  const monthly = cards.some((card) => card.monthlyRemaining !== null)
  const size = narrow ? 56 : cards.length > 2 ? 72 : 80
  const width = Math.floor(((narrow ? 300 : 400) - 32 - 80) / cards.length)
  const windowLabel = (text: string, fill: "status-info" | "status-success" | "surface-4") =>
    ui.row({ gap: 6, h: 20, align: "center" }, [
      ui.box({ w: 7, h: 7, radius: 4, fill }, []),
      ui.text(text, LABEL),
    ])
  const labels = ui.col({ w: 80, gap: 6, pt: size + 6 }, [
    ui.text("Remaining", { ...LABEL, h: 20, size: 11 }),
    windowLabel("Weekly", WEEK),
    windowLabel("5h", SHORT),
    ...(monthly ? [windowLabel("Monthly", "surface-4")] : []),
  ])
  return ui.row({ align: "start", justify: "center" }, [
    labels,
    ...cards.map((card) => {
      const name = card.id === "zai" ? "Z.AI" : card.id === "go" ? "Go" : card.id === "gpt" ? "GPT" : card.id === "claude" ? "Claude" : card.name
      const label = card.peakBadge ? `${name} · ${card.peakBadge}` : name
      return ui.col({ key: `model-hub-${card.id}`, w: width, gap: 6, help: card.hover }, [
        ui.row({ justify: "center" }, [rings(ui, card, size)]),
        ui.text(label, { ...NAME, h: 20 }),
        amount(ui, card.weeklyPresent ? card.weeklyRemaining : null, card.weeklyPace),
        shortAmount(ui, card),
        ...(monthly ? [amount(ui, card.monthlyRemaining)] : []),
        ...(card.ageText ? [ui.text(card.ageText, { ...SUBTITLE, textAlign: "center", wrap: true })] : []),
      ])
    }),
  ])
}

/** Compact session-header indicator: follows the active chat model; neutral Model Hub when no card applies. */
export function buildHubHeaderItem(ui: UiLibrary, hub: HubSnapshot | null, now: number, input: HubHeaderInput): UiNode {
  const focus = resolveHubFocus(hub, now, input)
  const card = focus.card
  let hover: string
  let label: string
  const children: UiNode[] = []
  if (card) {
    hover = `${card.hover}${card.ageText ? `\n${card.ageText}` : ""}`
    label = `Model Hub · ${card.name} · ${hover.replace(/\n/g, " · ")}`
    children.push(rings(ui, card, 28))
    if (!input.compact) {
      children.push(ui.text(focusSummary(card), {
        size: 12, tabular: true, noWrap: true, color: hubToneColor(card.tone),
      }))
    }
  } else {
    const reason = neutralReasonText(focus.reason)
    hover = `Model Hub · ${reason}`
    label = hover
    children.push(ui.text("Model Hub", { size: 12, color: "text-weaker", noWrap: true }))
  }
  return ui.row({ align: "center" }, [
    ui.row(
      {
        key: input.key,
        gap: 6,
        px: 8,
        h: input.compact ? 28 : 32,
        radius: 6,
        align: "center",
        hover: "surface-hover",
        press: "surface-press",
        role: "button",
        focusable: true,
        label,
        help: hover,
        onPress: input.open,
      },
      children,
    ),
  ])
}

export type HubDetailsInput = {
  at: Ask | undefined
  narrow?: boolean
}

/** Tight 400pt native popover; shared labels and equal subscription columns. */
export function buildHubDetails(ui: UiLibrary, model: UsageModel, now: number, input: HubDetailsInput): UiNode {
  const hub = model.hub()
  const cards = hubCards(hub, now)
  const muted = unavailableLines(hub)
  const refreshing = model.refreshing() || model.hubRefreshing()
  const cooldown = Math.max(0, model.cooldownSeconds())
  const initialFailure = hub !== null && cards.length === 0 && muted.length === 0
  const retryNote = model.hubRefreshError() !== undefined ? "Last refresh failed" : null

  const layout = cards.length ? comparison(ui, cards, !!input.narrow) : null
  const emptyState =
    hub === null
      ? ui.row({ gap: 8, align: "center" }, [ui.loader({ size: 16 }), ui.text("Loading usage…", SUBTITLE)])
      : initialFailure
        ? ui.text("Usage temporarily unavailable", { size: 12, color: "text-weaker", wrap: true })
        : null

  const buttonText = cooldown > 0 ? `Retry in ${cooldown}s` : initialFailure || retryNote !== null ? "Retry" : "Refresh"

  return ui.box(input.narrow ? { ...CARD, w: 300, maxW: 300 } : CARD, [
    ui.col({ pad: 14, gap: 14 }, [
      ui.row({ align: "center", justify: "between" }, [
        ui.text("Model Hub", TITLE),
        ...(cards.length ? [ui.text(hubHeaderText(hub, now).replace(/^Model Hub · /, ""), SUBTITLE)] : []),
      ]),
      ...(layout ? [layout] : []),
      ...(emptyState ? [emptyState] : []),
      ui.row({ justify: "between", align: "center" }, [
        ui.col({ grow: 1, gap: 2 }, [
          ...muted.map((line, index) =>
            ui.text(line.text, { key: `model-hub-muted-${index}`, size: 11, color: "text-weaker", wrap: true, help: line.tooltip }),
          ),
          ...(retryNote && cards.length > 0 ? [ui.text(retryNote, SUBTITLE)] : []),
        ]),
        ui.button({
          key: "model-hub-refresh",
          text: buttonText,
          variant: "ghost",
          size: "small",
          loading: refreshing,
          disabled: cooldown > 0,
          help: cooldown > 0 ? "Waiting before the next retry" : undefined,
          onPress: () => void model.refreshHub(true, input.at),
        }),
      ]),
    ]),
  ])
}

/** Narrow-layout pill: follows the active model; neutral Model Hub when no subscription card applies. */
export function buildHubPillView(
  hub: HubSnapshot | null,
  now: number,
  model?: ModelIdentity | null,
  options: { providerIDs?: unknown; mapping?: SubscriptionMapping; focus?: HubFocus } = {},
): ComposerPillView | undefined {
  const focus = resolveHubFocus(hub, now, { ...options, model })
  if (focus.card) {
    const card = focus.card
    return {
      icon: "ring",
      tone: card.tone,
      label: focusedPillText(card),
      title: `Model Hub · ${card.name} · ${focusSummary(card)}`,
    }
  }
  return {
    icon: "ring",
    label: "Model Hub",
    title: `Model Hub · ${neutralReasonText(focus.reason)}`,
  }
}
