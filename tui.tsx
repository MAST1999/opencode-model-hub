/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { ZaiUsageRpc, type HubSnapshot } from "./rpc.js"
import {
  focusSummary,
  hubCards,
  hubFocus,
  hubHeaderText,
  hubPillText,
  neutralReasonText,
  toneColor as hubToneColor,
  unavailableLines,
  type DisplayCard,
} from "./hubFormat.js"
import { readSubscriptionMapping, type ModelIdentity, type SubscriptionMapping } from "./hubDisplay.js"

/**
 * zai-usage — TUI part.
 *
 * One consolidated Model Hub sidebar widget lists every permitted
 * subscription and shows a focused indicator for the active chat model's
 * subscription (neutral Model Hub when unmapped, excluded or unreadable).
 * Reset times render in the system's local timezone. Data refreshes after
 * every agent turn (pushed by the server part), every few minutes while
 * visible, and on click.
 */

const PERIODIC_REFRESH_MS = 5 * 60_000
const CLOCK_TICK_MS = 30_000
const LABEL_WIDTH = 6
const BAR_CELLS = 9

type HubState = {
  snapshot: HubSnapshot | null
  refreshing: boolean
  hovered: string | null
}

export default Plugin.define({
  id: "zai-usage.tui",
  setup(context) {
    const rpc = context.client.rpc(ZaiUsageRpc)
    const [hubState, updateHubState] = context.storage.memory("hubState", {
      initial: { snapshot: null as HubSnapshot | null, refreshing: false, hovered: null } as HubState,
    })
    const subscriptionOptions: { providerIDs: unknown; mapping: SubscriptionMapping | undefined } = {
      providerIDs: context.options.providerIDs,
      mapping: readSubscriptionMapping(context.options),
    }

    /* ---------------- data ------------------------------------------------ */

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

    /* ---------------- Model Hub widget ---------------------------------- */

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

      /** Reactive to the active chat model; neutral when unmapped/excluded/unreadable. */
      const focus = createMemo(() => {
        void clockTick()
        const current = plugin.ui.model.current()
        const model: ModelIdentity | undefined = current
          ? { providerID: current.providerID, modelID: current.modelID, variant: current.variant }
          : undefined
        return hubFocus(hubState.snapshot, Date.now(), model, subscriptionOptions)
      })
      const focusLine = createMemo(() => {
        const current = focus()
        if (current.card) return `${current.card.rings}  ${current.card.name} · ${focusSummary(current.card)}`
        return `Model Hub · ${neutralReasonText(current.reason)}`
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
          <box
            onMouseUp={(event) => {
              event.stopPropagation()
              void refreshHub(true)
            }}
          >
            <text fg={focus().card ? toneColor(focus().card!.tone) : plugin.theme.text.muted} wrapMode="none" truncate>
              {focusLine()}
            </text>
          </box>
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
                  {`${card.rings}  ${card.stale ? card.ageText : card.name}${card.peakBadge ? ` · ${card.peakBadge}` : ""}`}
                </text>
                <text fg={plugin.theme.text.muted} wrapMode="none" truncate>
                  {`${card.weeklyLabel} ${card.weeklyPresent ? `${Math.round(card.weeklyRemaining)}%` : "—"} · ${card.weeklyPresent ? card.weeklyCue : "—"}`}
                </text>
                <Show when={card.shortHiddenReason !== "suppressed"}>
                  <text fg={plugin.theme.text.muted} wrapMode="none" truncate>
                    {`${card.shortLabel} ${card.shortPresent ? `${Math.round(card.shortRemaining)}%` : "—"} · ${card.shortPresent ? card.shortCue : "—"}`}
                  </text>
                </Show>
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
          // Host owns /usage; this command avoids the collision and is bound
          // for keyboard access as well as the palette. The old /zai-usage
          // refresh command/alias was removed.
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
      offHubUpdated()
      offWarning()
      removeHubWidget()
    }
  },
})
