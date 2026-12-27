import type { UsageSnapshot, UsageWindow } from "../../rpc.js"
import { type ResetNames, peakStatus, tightestWindow } from "../../usage.js"
import { peakWindowLabel } from "../../peak.js"
import { percent, readingAge, resetText, summarize, toneColor, type Tone, toneOf } from "./format.js"
import type { Ask, UsageModel } from "./model.js"

/**
 * What the Desktop part draws, as trees of `ui.*` nodes. Every function here
 * only reads: a render must be synchronous and must not change state.
 */

/** Text as the app's own chrome writes it. Shared props are made once. */
const CHIP_TEXT = { size: 13, noWrap: true } satisfies UiTextProps
const NOTE = { size: 12, color: "text-muted" } satisfies UiTextProps
const FAILURE = { size: 12, color: "status-danger" } satisfies UiTextProps
const RING = { size: 16, strokeWidth: 2 } satisfies Pick<UiProgressCircleProps, "size" | "strokeWidth">
/** The popover draws its own card: a plugin popover is bare unless the plugin frames it. */
const CARD = { radius: 12, border: "border-weak", fill: "surface-1", shadow: "floating" } satisfies UiBoxProps

type Child = UiNode | string

/** True while the indicators have something to show: a reading without windows hides them. */
export function hasToShow(snapshot: UsageSnapshot | null): boolean {
  return snapshot === null || !snapshot.ok || snapshot.windows.length > 0
}

export type HeaderInput = {
  /** The item's key among its siblings: the anchor its popover opens beside. */
  key: string
  /** The title needs the room, so the item shows the percent alone. */
  compact: boolean
  /** Opens the details; the host places them, moves focus in and closes them. */
  open: () => void
}

/**
 * The session header item: the window with the least headroom, as a ring of the
 * share already used (D1) and a line of text (D20).
 */
export function buildHeaderItem(
  ui: UiLibrary,
  snapshot: UsageSnapshot | null,
  names: ResetNames,
  now: number,
  input: HeaderInput,
): UiNode {
  const tightest = snapshot !== null && snapshot.ok ? tightestWindow(snapshot.windows) : undefined
  const tone: Tone | undefined = tightest === undefined ? undefined : toneOf(tightest)
  // Screen readers get every window; the tooltip repeats what a compact item leaves out.
  const label = snapshot === null ? "Z.AI Coding Plan: loading usage…" : `Z.AI Coding Plan: ${summarize(snapshot, names, now)}`
  const hint =
    tightest === undefined
      ? "Z.AI Coding Plan"
      : input.compact
        ? `${tightest.label} ${percent(tightest.usedPercent)}% used · ${resetText(names, tightest, now)}`
        : "Z.AI Coding Plan · click for details"

  const children: Child[] = []
  if (snapshot === null) {
    children.push(ui.loader({ size: 16 }))
    if (!input.compact) children.push(ui.text("loading usage…", CHIP_TEXT, { color: "text-muted" }))
  } else if (!snapshot.ok || tightest === undefined || tone === undefined) {
    children.push(ui.progressCircle({ percentage: 0, ...RING, progress: "icon-weaker" }))
    if (!input.compact) children.push(ui.text("usage unavailable", CHIP_TEXT, { color: "text-muted" }))
  } else {
    children.push(ui.progressCircle({ percentage: tightest.usedPercent, ...RING, progress: toneColor(tone) }))
    if (input.compact) {
      children.push(ui.text(`${percent(tightest.usedPercent)}%`, CHIP_TEXT, { color: toneColor(tone), tabular: true }))
    } else {
      children.push(
        ui.text(tightest.label, CHIP_TEXT),
        ui.text(`${percent(tightest.usedPercent)}% used`, CHIP_TEXT, { color: toneColor(tone), tabular: true }),
        ui.text(`· ${resetText(names, tightest, now)}`, CHIP_TEXT, { color: "text-muted" }),
      )
    }
  }
  // The slot's root takes the slot's own identity, so the anchor sits inside a wrapper.
  return ui.row({ align: "center" }, [
    ui.row(
      {
        key: input.key,
        gap: 6,
        px: 8,
        h: 28,
        radius: 6,
        align: "center",
        hover: "surface-hover",
        press: "surface-press",
        role: "button",
        focusable: true,
        label,
        help: hint,
        onPress: input.open,
      },
      children,
    ),
  ])
}

/** One window of the popover: its label, a bar of the share used, the number, and when it resets. */
function buildWindowRow(ui: UiLibrary, names: ResetNames, now: number, window: UsageWindow): UiNode {
  return ui.col({ key: `zai-usage-window-${window.id}`, gap: 2 }, [
    ui.row({ gap: 8, align: "center" }, [
      ui.text(window.label, { size: 12, color: "text-muted", w: 52, noWrap: true }),
      ui.row({ grow: 1, h: 6, radius: 3, fill: "surface-4", clip: true }, [
        ui.box({ h: 6, grow: Math.max(window.usedPercent, 0.0001), fill: toneColor(toneOf(window)) }),
        ui.box({ h: 6, grow: Math.max(100 - window.usedPercent, 0.0001) }),
      ]),
      ui.text(`${percent(window.usedPercent)}% used`, { size: 13, weight: "medium", tabular: true }),
    ]),
    ui.row({ gap: 8 }, [
      ui.box({ w: 52 }),
      ui.text(`resets ${resetText(names, window, now)}`, { size: 11, color: "text-muted" }),
    ]),
  ])
}

export type DetailsInput = {
  /** Where Refresh asks: the indicator's own location. Left out, the ask goes where the last indicator to come on screen runs. */
  at: Ask | undefined
  /** Closes the popover; the pill's menu is the host's and closes itself. */
  close?: () => void
}

/** The details: every window, how old the reading is, and Refresh (Retry when an ask did not deliver). */
export function buildDetails(ui: UiLibrary, model: UsageModel, names: ResetNames, now: number, input: DetailsInput): UiNode {
  const latest = model.snapshot()
  const refreshing = model.refreshing()
  const refreshError = model.refreshError()
  const peak = peakStatus(now)
  // The popover's second line: "MAX plan · 2m ago", "coding plan · refreshing…", or why nothing shows.
  const age = readingAge(latest, refreshing, now)
  const head =
    latest !== null && latest.ok && age !== undefined
      ? `${latest.level !== "" ? `${latest.level.toUpperCase()} plan` : "coding plan"} · ${age}`
      : latest === null
        ? "loading usage…"
        : "usage unavailable"

  const body: Child[] = []
  if (latest === null || !latest.ok) {
    body.push(ui.text(latest?.error ?? "waiting for the first reading…", FAILURE))
  } else {
    if (latest.windows.length === 0) body.push(ui.text("no quota windows reported", NOTE))
    if (refreshError !== undefined) body.push(ui.text(`last refresh failed: ${refreshError}`, FAILURE))
    for (const window of latest.windows) body.push(buildWindowRow(ui, names, now, window))
  }
  // Retry, not Refresh, whenever an ask did not deliver: no reading, or one kept through a failed ask.
  const failed = latest?.ok === false || refreshError !== undefined
  const actions: UiNode[] = [
    ui.button({
      key: "zai-usage-refresh",
      text: failed ? "Retry" : "Refresh",
      variant: "neutral",
      size: "small",
      loading: refreshing,
      onPress: () => void model.refresh(true, input.at),
    }),
  ]
  if (input.close !== undefined) {
    const close = input.close
    actions.push(ui.button({ key: "zai-usage-close", text: "Close", variant: "ghost", size: "small", onPress: close }))
  }
  return ui.box(CARD, [
    ui.col({ pad: 10, gap: 8 }, [
      ui.col({ gap: 2 }, [
        ui.text("Z.AI Coding Plan", { size: 13, weight: "medium" }),
        ui.row({ gap: 4 }, [
          ui.text(head, { size: 11, color: "text-muted", noWrap: true }),
          ui.text(`· ${peakWindowLabel(peak)}`, { size: 11, color: peak.peak || peak.nearPeak ? "status-warning" : "status-success", noWrap: true }),
        ]),
      ]),
      ...body,
      ui.row({ gap: 8, justify: "end" }, actions),
    ]),
  ])
}

/**
 * What the composer pill shows above the prompt box, where the app has no session
 * header: the tightest window on one line. `title` is its accessible name, so it
 * says what the label does.
 */
export function buildPillView(snapshot: UsageSnapshot | null, names: ResetNames, now: number): ComposerPillView | undefined {
  if (snapshot === null) return { icon: "ring", label: "loading usage…", title: "Z.AI Coding Plan: loading usage…" }
  if (!snapshot.ok) return { icon: "ring", label: "usage unavailable", title: `Z.AI Coding Plan: ${snapshot.error ?? ""}` }
  const tightest = tightestWindow(snapshot.windows)
  if (tightest === undefined) return undefined
  const label = `${tightest.label} ${percent(tightest.usedPercent)}% used · ${resetText(names, tightest, now)}`
  return { icon: "ring", tone: toneOf(tightest), label, title: `Z.AI Coding Plan: ${label}` }
}