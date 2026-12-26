/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { ZaiUsageRpc, type HubSnapshot, type UsageSnapshot, type UsageWindow } from "./rpc.js"
import { hubCards, hubHeaderText, hubPillText, toneColor as hubToneColor, unavailableLines, type DisplayCard } from "./hubFormat.js"
import {
  formatAge,
  formatBar,
  formatReset,
  matchesWidgetProvider,
  peakStatus,
  remainingTone,
  widgetProviderIDs,
} from "./usage.js"

/**
 * zai-usage — TUI part.
 *
 * Shows the GLM Coding Plan remaining usage in the sidebar whenever the
 * selected model comes from the Z.AI Coding Plan provider. Reset times
 * render in the system's local timezone. Data refreshes after every agent
 * turn (pushed by the server part), every few minutes while visible, and on
 * click.
 */

const PERIODIC_REFRESH_MS = 5 * 60_000
const CLOCK_TICK_MS = 30_000
const LABEL_WIDTH = 6
const BAR_CELLS = 9

type WidgetState = {
  snapshot: UsageSnapshot | null
  refreshing: boolean
}

type HubState = {
  snapshot: HubSnapshot | null
  refreshing: boolean
  hovered: string | null
}

function formatPercent(value: number): string {
  return `${String(Math.round(value)).padStart(3, " ")}%`
}

/** ≤30 chars: "Weekly ████████░ 69% · Nov 29" — percent and bar show usage, local-timezone reset. */
function windowLine(window: UsageWindow): string {
  const label = window.label.slice(0, LABEL_WIDTH).padEnd(LABEL_WIDTH, " ")
  const bar = formatBar(window.usedPercent, BAR_CELLS)
  const reset = window.resetAt !== null ? ` · ${formatReset(window.resetAt)}` : ""
  return `${label} ${bar} ${formatPercent(window.usedPercent)}${reset}`
}

function summarize(snapshot: UsageSnapshot): string {
  if (!snapshot.ok) return snapshot.error ?? "usage unavailable"
  const level = snapshot.level ? `${snapshot.level.toUpperCase()} plan · ` : ""
  const windows = snapshot.windows.map(windowLine).map((line) => line.replace(/\s+/g, " ").trim())
  return windows.length > 0 ? `${level}${windows.join(" · ")}` : `${level}no quota windows reported`
}

export default Plugin.define({
  id: "zai-usage.tui",
  setup(context) {
    const rpc = context.client.rpc(ZaiUsageRpc)
    const [state, updateState] = context.storage.memory("state", {
      initial: { snapshot: null as UsageSnapshot | null, refreshing: false } as WidgetState,
    })
    const [hubState, updateHubState] = context.storage.memory("hubState", {
      initial: { snapshot: null as HubSnapshot | null, refreshing: false, hovered: null } as HubState,
    })

    const matchProviderIDs = widgetProviderIDs(context.options.providerIDs)

    /* ---------------- data ------------------------------------------------ */

    async function refresh(force: boolean): Promise<void> {
      updateState((draft) => {
        draft.refreshing = true
      })
      try {
        const result = (await rpc.getUsage({ force })) as UsageSnapshot
        updateState((draft) => {
          draft.snapshot = result
          draft.refreshing = false
        })
      } catch (error) {
        updateState((draft) => {
          draft.refreshing = false
          if (draft.snapshot?.ok === true) return
          draft.snapshot = {
            ok: false,
            level: "",
            windows: [],
            error: error instanceof Error ? error.message : String(error),
            fetchedAt: Date.now(),
          }
        })
      }
    }

    // Exponential client backoff on RPC errors (30s → 15min); dedups auto,
    // forced, post-turn and reset triggers into one guard.
    let hubFailures = 0
    let hubNextRetryAt = 0
    async function refreshHub(force: boolean): Promise<void> {
      const started = Date.now()
      if (started < hubNextRetryAt) return
      updateHubState((draft) => {
        draft.refreshing = true
      })
      try {
        const result = (await rpc.getHub({ force })) as HubSnapshot
        hubFailures = 0
        hubNextRetryAt = 0
        updateHubState((draft) => {
          draft.snapshot = result
          draft.refreshing = false
        })
      } catch (error) {
        hubFailures += 1
        hubNextRetryAt = started + Math.min(15 * 60_000, 30_000 * Math.pow(2, hubFailures - 1))
        updateHubState((draft) => {
          draft.refreshing = false
          if (draft.snapshot !== null) return
          draft.snapshot = { ok: false, subscriptions: [], fetchedAt: 0 }
        })
      }
    }

    const offUpdated = rpc.events.on("updated", ({ data }) => {
      updateState((draft) => {
        draft.snapshot = data as UsageSnapshot
        draft.refreshing = false
      })
    })

    const offHubUpdated = rpc.events.on("hubUpdated", ({ data }) => {
      updateHubState((draft) => {
        draft.snapshot = data as HubSnapshot
        draft.refreshing = false
      })
    })

    // Quota warnings arrive as RPC events so every open TUI gets the toast,
    // regardless of which session or model is selected.
    const offWarning = rpc.events.on("warning", ({ data }) => {
      const warning = data as { kind: "warning" | "restored"; title: string; message: string }
      context.ui.toast.show({
        title: warning.title,
        message: warning.message,
        variant: warning.kind === "restored" ? "success" : "warning",
      })
    })

    /* ---------------- widget ---------------------------------------------- */

    function UsageWidget() {
      const plugin = usePlugin()

      /** Reactive: re-evaluates when the selected model changes. */
      const active = createMemo(() => matchesWidgetProvider(plugin.ui.model.current()?.providerID, matchProviderIDs))

      // Fetch as soon as the widget becomes relevant (and after a reload).
      createEffect(() => {
        if (active()) void refresh(false)
      })

      // Keep it fresh while visible; cleared automatically when deactivated.
      createEffect(() => {
        if (!active()) return
        const timer = setInterval(() => void refresh(false), PERIODIC_REFRESH_MS)
        const ticker = setInterval(() => setClockTick(Date.now()), CLOCK_TICK_MS)
        onCleanup(() => {
          clearInterval(timer)
          clearInterval(ticker)
        })
      })

      const snapshot = () => state.snapshot
      const header = () => "Z.AI Coding Plan"

      /** Ticks so time-derived output (peak status, age) stays current. */
      const [clockTick, setClockTick] = createSignal(Date.now())

      /**
       * Subline parts. Reads the store and the ticker, so the peak segment
       * flips within 30s of a 14:00/18:00 SGT boundary even without traffic.
       */
      const statusLine = createMemo(() => {
        void clockTick()
        const status = peakStatus()
        const current = state.snapshot
        if (current === null) return { left: "loading usage…", status }
        if (!current.ok) return { left: "usage unavailable", status }
        const level = current.level ? `${current.level.toUpperCase()} plan` : "coding plan"
        const age = state.refreshing ? "refreshing…" : formatAge(current.fetchedAt)
        return { left: `${level} · ${age}`, status }
      })

      const themeColor = <T,>(name: string, fallback: T): T | string => {
        const theme = plugin.theme as Record<string, unknown>
        return typeof theme[name] === "string" ? (theme[name] as string) : fallback
      }

      const toneColor = (remainingPercent: number) => {
        const tone = remainingTone(remainingPercent)
        const theme = plugin.theme as Record<string, unknown> & { text: { base: unknown; muted: unknown; faint: unknown } }
        const color = theme[tone]
        return typeof color === "string" ? color : plugin.theme.text.base
      }

      return (
        <Show when={active()}>
          <box
            flexDirection="column"
            width="100%"
            onMouseUp={(event) => {
              event.stopPropagation()
              void refresh(true)
            }}
          >
            <text fg={plugin.theme.text.base} wrapMode="none" truncate>
              {header()}
            </text>
            <box height={1} flexDirection="row">
              <text fg={plugin.theme.text.faint} wrapMode="none" truncate>
                {`${statusLine().left} · `}
              </text>
              <text
                fg={
                  statusLine().status.peak
                    ? themeColor("warning", plugin.theme.text.muted)
                    : themeColor("success", plugin.theme.text.muted)
                }
                wrapMode="none"
                truncate
              >
                {statusLine().status.label}
              </text>
            </box>
            <For each={snapshot()?.ok === true ? snapshot()!.windows : []}>
              {(window) => (
                <text fg={toneColor(window.remainingPercent)} wrapMode="none" truncate>
                  {windowLine(window)}
                </text>
              )}
            </For>
            <Show when={snapshot() !== null && snapshot()!.ok !== true}>
              <text fg={plugin.theme.text.faint} wrapMode="none" truncate>
                {`  ${snapshot()?.error ?? ""} (click to retry)`.trim()}
              </text>
            </Show>
          </box>
        </Show>
      )
    }

    const removeWidget = context.ui.slot({
      append: "sidebar.footer",
      render: () => <UsageWidget />,
    })

    /* ---------------- Model Hub dashboard ------------------------------- */

    function HubWidget() {
      const plugin = usePlugin()
      const [clockTick, setClockTick] = createSignal(Date.now())

      createEffect(() => {
        void refreshHub(false)
      })
      createEffect(() => {
        const timer = setInterval(() => void refreshHub(false), PERIODIC_REFRESH_MS)
        const ticker = setInterval(() => setClockTick(Date.now()), CLOCK_TICK_MS)
        onCleanup(() => {
          clearInterval(timer)
          clearInterval(ticker)
        })
      })

      const header = createMemo(() => {
        void clockTick()
        return hubHeaderText(hubState.snapshot, Date.now())
      })
      const cards = createMemo(() => {
        void clockTick()
        return hubCards(hubState.snapshot, Date.now())
      })
      const muted = createMemo(() => {
        void clockTick()
        return unavailableLines(hubState.snapshot)
      })
      const hoveredLines = createMemo(() => {
        const id = hubState.hovered
        const detail = cards().find((row) => row.id === id)?.hover ?? ""
        return detail ? detail.split("\n") : []
      })
      const toneColor = (tone: "success" | "warning" | "danger") => {
        const color = hubToneColor(tone)
        const theme = plugin.theme as Record<string, unknown> & { text: { base: unknown } }
        return typeof theme[color] === "string" ? (theme[color] as string) : plugin.theme.text.base
      }
      const monthlyColor = (card: DisplayCard) => {
        const color = hubToneColor(card.monthlyTone)
        const theme = plugin.theme as Record<string, unknown> & { text: { base: unknown } }
        return typeof theme[color] === "string" ? (theme[color] as string) : plugin.theme.text.base
      }

      return (
        <box flexDirection="column" width="100%">
          <text fg={plugin.theme.text.base} wrapMode="none" truncate>
            {header()}
          </text>
          <For each={cards()}>
            {(card) => (
              <box
                flexDirection="column"
                onMouseOver={(event) => {
                  event.stopPropagation()
                  updateHubState((draft) => {
                    draft.hovered = card.id
                  })
                }}
                onMouseOut={(event) => {
                  event.stopPropagation()
                  updateHubState((draft) => {
                    if (draft.hovered === card.id) draft.hovered = null
                  })
                }}
                onMouseUp={(event) => {
                  event.stopPropagation()
                  void refreshHub(true)
                }}
              >
                <text fg={toneColor(card.tone)} wrapMode="none" truncate>
                  {`${card.rings}  ${card.stale ? card.ageText : card.name}`}
                </text>
                <text fg={plugin.theme.text.muted} wrapMode="none" truncate>
                  {`Weekly ${card.weeklyRemaining === null ? "—" : `${Math.round(card.weeklyRemaining)}%`} · ${card.weeklyCue}`}
                </text>
                <text fg={plugin.theme.text.muted} wrapMode="none" truncate>
                  {`${card.shortLabel} ${card.shortRemaining === null ? "—" : `${Math.round(card.shortRemaining)}%`} · ${card.shortCue}`}
                </text>
                <Show when={card.monthlyShort !== null}>
                  <text fg={monthlyColor(card)} wrapMode="none" truncate>
                    {card.monthlyShort!}
                  </text>
                </Show>
              </box>
            )}
          </For>
          <For each={muted()}>
            {(line) => (
              <text fg={plugin.theme.text.faint} wrapMode="none" truncate>
                {line.text}
              </text>
            )}
          </For>
          <For each={hoveredLines()}>
            {(line) => (
              <text fg={plugin.theme.text.faint} wrapMode="word">
                {line}
              </text>
            )}
          </For>
        </box>
      )
    }

    const removeHubWidget = context.ui.slot({
      append: "sidebar.footer",
      render: () => <HubWidget />,
    })
    /* ---------------- commands -------------------------------------------- */

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "zai.usage.refresh",
          title: "Z.AI usage: refresh now",
          group: "Z.AI",
          palette: true,
          slash: { name: "zai-usage" },
          run: async () => {
            await refresh(true)
            const current = state.snapshot
            context.ui.toast.show({
              title: "Z.AI Coding Plan",
              message: current ? summarize(current) : "no data",
              variant: current?.ok === true ? "success" : "warning",
            })
          },
        },
        {
          // Host owns /usage; this command avoids the collision and is bound
          // for keyboard access as well as the palette.
          id: "model-hub.dashboard",
          title: "Model Hub: dashboard",
          group: "Model Hub",
          bind: "ctrl+alt+u",
          palette: true,
          slash: { name: "model-hub" },
          run: async () => {
            const cooldown = Math.ceil(Math.max(0, hubNextRetryAt - Date.now()) / 1000)
            if (cooldown > 0) {
              context.ui.toast.show({ title: "Model Hub", message: `Try again in ${cooldown}s`, variant: "warning" })
              return
            }
            await refreshHub(true)
            const current = hubState.snapshot
            context.ui.toast.show({
              title: "Model Hub",
              message: current === null ? "Loading usage…" : hubPillText(current, Date.now()),
              variant: current?.ok === true ? "success" : "warning",
            })
          },
        },
      ],
    }))

    /* ---------------- cleanup ---------------------------------------------- */

    return () => {
      offUpdated()
      offHubUpdated()
      offWarning()
      removeWidget()
      removeHubWidget()
    }
  },
})
