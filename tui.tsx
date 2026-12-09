/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { ZaiUsageRpc, type UsageSnapshot, type UsageWindow } from "./rpc.js"
import { formatAge, formatBar, formatReset, peakStatus, remainingTone } from "./usage.js"

/**
 * zai-usage — TUI part.
 *
 * Shows the GLM Coding Plan remaining usage in the sidebar whenever the
 * selected model comes from the Z.AI Coding Plan provider. Reset times
 * render in the system's local timezone. Data refreshes after every agent
 * turn (pushed by the server part), every few minutes while visible, and on
 * click.
 */

const DEFAULT_PROVIDER_IDS = ["zai-coding-plan", "zhipuai-coding-plan"]
const PERIODIC_REFRESH_MS = 5 * 60_000
const CLOCK_TICK_MS = 30_000
const LABEL_WIDTH = 6
const BAR_CELLS = 9

type WidgetState = {
  snapshot: UsageSnapshot | null
  refreshing: boolean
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

    const rawProviderIDs = context.options.providerIDs
    const providerIDs = (
      Array.isArray(rawProviderIDs)
        ? rawProviderIDs.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim().toLowerCase())
        : []
    )
    const matchProviderIDs = providerIDs.length > 0 ? providerIDs : DEFAULT_PROVIDER_IDS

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

    const offUpdated = rpc.events.on("updated", ({ data }) => {
      updateState((draft) => {
        draft.snapshot = data as UsageSnapshot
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
      const active = createMemo(() => {
        const current = plugin.ui.model.current()
        if (current === undefined) return false
        const id = current.providerID.toLowerCase()
        return matchProviderIDs.includes(id) || id.includes("zai-coding") || id.includes("zhipu")
      })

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
      ],
    }))

    /* ---------------- cleanup ---------------------------------------------- */

    return () => {
      offUpdated()
      offWarning()
      removeWidget()
    }
  },
})
