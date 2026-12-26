import type { HubSnapshot } from "../../rpc.js"
import {
  type DisplayCard,
  hubCards,
  hubHeaderText,
  hubPillText,
  unavailableLines,
} from "../../hubFormat.js"
import type { Ask, UsageModel } from "./model.js"

/**
 * Compact Model Hub views for OpenCode Desktop 2.6+.
 * Rings, centered name, 5h/weekly remaining, tiny pace cue and short Go
 * monthly line. Countdowns, rates and projection live on hover only.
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
}

/** True while there is anything to show in the popover (incl. loading). */
export function hasHubToShow(hub: HubSnapshot | null): boolean {
  return hub === null || hub.subscriptions.length > 0
}

// The compact renderer measures strokes in local ring units.
const WEEK = "status-info"
const SHORT = "status-success"
function rings(ui: UiLibrary, card: DisplayCard, size: number): UiNode {
  const inner = Math.round(size * 0.34) * 2
  const inset = (size - inner) / 2
  return ui.box({ w: size, h: size, opacity: card.stale ? 0.55 : 1 }, [
    ...(card.weeklyPresent ? [ui.progressCircle({ size, strokeWidth: 1.05, percentage: card.weeklyRemaining, progress: WEEK, track: "surface-3" })] : []),
    ...(card.shortPresent ? [ui.progressCircle({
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
      const name = card.id === "zai" ? "Z.AI" : card.id === "gpt" ? "GPT" : card.id === "go" ? "Go" : card.name
      return ui.col({ key: `model-hub-${card.id}`, w: width, gap: 6, help: card.hover }, [
        ui.row({ justify: "center" }, [rings(ui, card, size)]),
        ui.text(name, { ...NAME, h: 20 }),
        amount(ui, card.weeklyPresent ? card.weeklyRemaining : null, card.weeklyPace),
        amount(ui, card.shortPresent ? card.shortRemaining : null, card.shortPace),
        ...(monthly ? [amount(ui, card.monthlyRemaining)] : []),
        ...(card.ageText ? [ui.text(card.ageText, { ...SUBTITLE, textAlign: "center", wrap: true })] : []),
      ])
    }),
  ])
}
/** Compact session-header item: small rings only, no empty rings on missing data. */
export function buildHubHeaderItem(ui: UiLibrary, hub: HubSnapshot | null, now: number, input: HubHeaderInput): UiNode {
  const card = hubCards(hub, now)[0]
  const hover = card ? `${card.hover}${card.ageText ? `\n${card.ageText}` : ""}` : hub === null ? "Loading…" : "Quota unavailable"
  const label = `Model Hub · ${hover.replace(/\n/g, " · ")}`
  const children: UiNode[] = card
    ? [
        rings(ui, card, 28),
        ...(input.compact || !card.shortPresent ? [] : [ui.text(`5h ${Math.round(card.shortRemaining)}%`, { size: 12, tabular: true, color: "text-muted", noWrap: true })]),
      ]
    : [ui.text("Hub", { size: 12, color: "text-weaker", noWrap: true })]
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

/** Narrow-layout pill: human-readable summary, no raw backend text. */
export function buildHubPillView(hub: HubSnapshot | null, now: number): ComposerPillView | undefined {
  return { icon: "ring", label: hubPillText(hub, now), title: hubHeaderText(hub, now) }
}