import { matchesWidgetProvider, widgetProviderIDs } from "../../usage.js"
import { hubPillText } from "../../hubFormat.js"
import { hostResetNames, summarize } from "./format.js"
import { buildHubDetails, buildHubHeaderItem, buildHubPillView, hasHubToShow } from "./hubViews.js"
import { type Ask, type WarningEvent, createUsageModel } from "./model.js"
import { buildDetails, buildHeaderItem, buildPillView, hasToShow } from "./views.js"

/**
 * zai-usage — Desktop part (OpenCode Desktop 2.6 and later, the Rune window half).
 *
 * Shows the GLM Coding Plan usage in the session header whenever the selected
 * model comes from the Z.AI Coding Plan provider — the same rule as the TUI
 * widget — and opens the details of every window on click. Where the app has no
 * session header (its narrow layout, under 768 points) a composer pill takes
 * over. Every rule it applies is a tested function in `usage.ts`; this file
 * only wires them to the app (DECISIONS.md, D20).
 *
 * Data is the server part's `zai.usage` RPC: read once when an indicator comes
 * on screen, then kept current by its `updated` events, by a 5-minute refresh
 * while an indicator shows (as the TUI), and by a re-ask once a window's reset
 * time has passed.
 */

/** Ids within the plugin: `Popover.Toggle` names these, the app the other two. */
const POPOVER_ID = "zai-usage"
const HUB_POPOVER_ID = "model-hub"

export function setup(ctx: WindowContext, ui: UiLibrary): void {
  const Layout = ctx.GetService("Layout")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")
  const Popover = ctx.GetService("Popover")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")
  const System = ctx.GetService("System")

  // Reset times in the app's own formats. `ctx.options` arrived in contract 1.20: read with a fallback.
  const names = hostResetNames((epochMs, style) => I18n.Date(epochMs, style))
  const providerIDs = widgetProviderIDs(ctx.options?.providerIDs)

  const model = createUsageModel(ctx, {
    onWarning: (warning: WarningEvent) => {
      const restored = warning.kind === "restored"
      Toast.Show({
        title: warning.title,
        description: warning.message,
        variant: restored ? "success" : "default",
        ...(restored ? {} : { icon: "circle-exclamation" }),
      })
    },
  })

  /* ---------------- gating: the TUI's rule, shared ---------------------- */

  function routed(): Session | undefined {
    const session = Sessions.Routed()
    return session === null || session === undefined ? undefined : session
  }

  /** The provider of the model a session's next prompt goes to: the composer's selection, else the session's model. */
  function providerOf(sessionId: string): string | undefined {
    const session = routed()
    if (session !== undefined && session.id === sessionId) {
      const model = Composer.Model()
      if (model !== null && model !== undefined) return model.providerId
    }
    return Sessions.Get(sessionId)?.providerId
  }

  const gated = (sessionId: string): boolean => matchesWidgetProvider(providerOf(sessionId), providerIDs)

  /** Where a session's asks go: its location, and the server that owns it. */
  function askFor(sessionId: string, directory: string | undefined): Ask {
    const session = Sessions.Get(sessionId)
    return { directory: directory ?? session?.directory, server: session?.serverId }
  }

  /** The header item shows on a session whose timeline is on screen, in the wide layout. */
  function headerOnScreen(sessionId: string | undefined, active: boolean | undefined): boolean {
    return sessionId !== undefined && active === true && !Layout.Narrow() && gated(sessionId)
  }

  /** The pill stands in once the app drops its session header, so the two never show together. */
  function pillOnScreen(sessionId: string | undefined): boolean {
    return sessionId !== undefined && Layout.Narrow() && gated(sessionId)
  }

  /** Whether the header item drew at its last render: its key is what the popover hangs from. */
  let headerDrawn = false

  /**
   * Gone with the popover open — the model was switched, the reading lost its windows, the
   * item stopped drawing, the window routes elsewhere — it does not stay open. Called from
   * handlers and deferred tasks, never from a render.
   */
  function closeIfGone(): void {
    if (!Popover.IsOpen(POPOVER_ID)) return
    const session = routed()
    const hangs = session !== undefined && headerDrawn && gated(session.id) && !Layout.Narrow() && hasToShow(model.snapshot())
    if (!hangs) Popover.Close()
  }
  model.changed.Connect(closeIfGone)

  /**
   * Re-reads the gate when the window routes another session, a session changes, or a model
   * was picked, and asks the window to redraw when the gate's answer changed.
   */
  let lastGate: string | undefined
  let lastRoute: string | undefined
  const gating = ctx.CreateSignal()
  function regate(): void {
    const session = routed()
    const route = session?.id
    if (route !== lastRoute) {
      // Another session, or none: nothing of the last one is on screen any more.
      lastRoute = route
      model.hide()
      headerDrawn = false
      closeIfGone()
    }
    const gate = session === undefined ? "" : `${route}:${providerOf(session.id) ?? ""}:${session.directory}`
    if (gate === lastGate) return
    lastGate = gate
    gating.Fire()
    closeIfGone()
  }
  Sessions.RoutedChanged.Connect(regate)
  Sessions.Changed.Connect(regate)
  Composer.PickerChanged.Connect(regate)

  /* ---------------- session header -------------------------------------- */

  ctx.AddSlot({
    id: "usage",
    at: "session.header",
    // After the app's own context indicator (order 10).
    order: 20,
    render: (view, props) => {
      const sessionId = props.sessionId
      if (sessionId === undefined || !headerOnScreen(sessionId, props.active)) {
        headerDrawn = false
        model.hide("legacy-header")
        // After the frame: a render closes nothing itself.
        task.defer(closeIfGone)
        return null
      }
      const at = askFor(sessionId, props.directory)
      model.show("legacy-header", `${sessionId}:${at.directory ?? ""}`, at)
      const snapshot = model.snapshot()
      // In the tree only while holding something to show. A reading without windows hides the item;
      // the cadence keeps asking in the meantime, so the windows come back on their own.
      if (!hasToShow(snapshot)) {
        headerDrawn = false
        task.defer(closeIfGone)
        return null
      }
      headerDrawn = true
      const key = `zai-usage-${sessionId}`
      const version = `${props.compact === true}:${model.changed.Version()}:${model.clock.Version()}:${I18n.Locale().id}`
      // The memo's key differs from the anchor's: keys are unique within a render.
      return view.Memo(`${key}:item`, version, () =>
        buildHeaderItem(ui, snapshot, names, System.Now(), {
          key,
          compact: props.compact === true,
          open: () =>
            Popover.Toggle({
              id: POPOVER_ID,
              anchorKey: key,
              triggerKey: key,
              side: "bottom",
              align: "end",
              data: { directory: at.directory, server: at.server },
            }),
        }),
      )
    },
  })

  /* ---------------- popover and composer pill (the narrow layout) ------- */

  ctx.AddPopover({
    id: POPOVER_ID,
    title: "Z.AI Coding Plan",
    width: 300,
    render: (view, popoverProps) => {
      const data = popoverProps.data
      const at: Ask | undefined =
        data === undefined ? undefined : { directory: data.directory as string | undefined, server: data.server as string | undefined }
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at?.directory ?? ""}:${at?.server ?? ""}:${I18n.Locale().id}`
      return view.Memo("zai-usage-popover", version, () =>
        buildDetails(ui, model, names, System.Now(), { at, close: () => Popover.Close() }),
      )
    },
  })

  ctx.AddComposerPill({
    id: "usage",
    show: (props) => {
      if (!pillOnScreen(props.sessionId)) {
        model.hide("legacy-pill")
        return undefined
      }
      const at = askFor(props.sessionId, props.directory)
      model.show("legacy-pill", `${props.sessionId}:${at.directory ?? ""}`, at)
      // The Z.AI pill stands in for the header only on Z.AI sessions; the
      // Model Hub summary is shown in the header and popover on wide windows.
      return buildPillView(model.snapshot(), names, System.Now())
    },
    // The host owns the capsule and the menu's frame; everything inside is the details.
    renderMenu: (view, props) => {
      const at = askFor(props.sessionId, props.directory)
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at.directory ?? ""}:${at.server ?? ""}:${I18n.Locale().id}`
      return view.Memo("zai-usage-pill-menu", version, () => buildDetails(ui, model, names, System.Now(), { at }))
    },
  })

  /* ---------------- Model Hub (all subscriptions) ----------------------- */

  let hubDrawn = false

  /** The hub dashboard is not provider-gated: it shows all subscriptions. */
  function hubOnScreen(sessionId: string | undefined, active: boolean | undefined): boolean {
    return sessionId !== undefined && active === true && !Layout.Narrow()
  }

  function closeHubIfGone(): void {
    if (!Popover.IsOpen(HUB_POPOVER_ID)) return
    const session = routed()
    const hangs = session !== undefined && hubDrawn && !Layout.Narrow() && hasHubToShow(model.hub())
    if (!hangs) Popover.Close()
  }
  model.changed.Connect(closeHubIfGone)
  Sessions.RoutedChanged.Connect(closeHubIfGone)

  ctx.AddSlot({
    id: "model-hub",
    at: "session.header",
    // Beside the existing Z.AI usage item (order 20).
    order: 21,
    render: (view, props) => {
      const sessionId = props.sessionId
      if (sessionId === undefined || !hubOnScreen(sessionId, props.active)) {
        hubDrawn = false
        model.hide("hub-header")
        task.defer(closeHubIfGone)
        return null
      }
      const at = askFor(sessionId, props.directory)
      model.show("hub-header", `${sessionId}:${at.directory ?? ""}`, at)
      const hub = model.hub()
      if (!hasHubToShow(hub)) {
        hubDrawn = false
        model.hide("hub-header")
        task.defer(closeHubIfGone)
        return null
      }
      hubDrawn = true
      const key = `model-hub-${sessionId}`
      const version = `${props.compact === true}:${model.changed.Version()}:${model.clock.Version()}:${I18n.Locale().id}`
      return view.Memo(`${key}:item`, version, () =>
        buildHubHeaderItem(ui, hub, System.Now(), {
          key,
          compact: props.compact === true,
          open: () =>
            Popover.Toggle({
              id: HUB_POPOVER_ID,
              anchorKey: key,
              triggerKey: key,
              side: "bottom",
              align: "end",
              data: { directory: at.directory, server: at.server, narrow: Layout.Narrow() },
            }),
        }),
      )
    },
  })

  ctx.AddPopover({
    id: HUB_POPOVER_ID,
    title: "Model Hub",
    width: 400,
    render: (view, popoverProps) => {
      const data = popoverProps.data
      const at: Ask | undefined =
        data === undefined ? undefined : { directory: data.directory as string | undefined, server: data.server as string | undefined }
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at?.directory ?? ""}:${at?.server ?? ""}:${data?.narrow === true}:${I18n.Locale().id}`
      return view.Memo("model-hub-popover", version, () =>
        buildHubDetails(ui, model, System.Now(), { at, narrow: data?.narrow === true }),
      )
    },
  })

  /** Narrow layout has no header: the hub gets its own composer pill and stacked menu. */
  function hubPillOnScreen(sessionId: string | undefined): boolean {
    return sessionId !== undefined && Layout.Narrow()
  }

  ctx.AddComposerPill({
    id: "model-hub",
    show: (props) => {
      if (!hubPillOnScreen(props.sessionId)) {
        model.hide("hub-pill")
        return undefined
      }
      const sessionId = props.sessionId!
      const at = askFor(sessionId, props.directory)
      model.show("hub-pill", `${sessionId}:${at.directory ?? ""}`, at)
      return buildHubPillView(model.hub(), System.Now())
    },
    renderMenu: (view, props) => {
      const at = askFor(props.sessionId, props.directory)
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at.directory ?? ""}:${at.server ?? ""}:${I18n.Locale().id}`
      return view.Memo("model-hub-pill-menu", version, () => buildHubDetails(ui, model, System.Now(), { at, narrow: true }))
    },
  })
  /* ---------------- command --------------------------------------------- */

  ctx.AddCommand({
    id: "refresh",
    title: "Z.AI usage: refresh now",
    group: "Z.AI",
    slash: { name: "zai-usage" },
    run: async () => {
      await model.refresh(true)
      const latest = model.snapshot()
      Toast.Show({
        title: "Z.AI Coding Plan",
        description: latest === null ? "no data" : summarize(latest, names, System.Now()),
        variant: latest?.ok === true ? "success" : "error",
      })
    },
  })

  // Keyboard-accessible dashboard command; the host owns /usage, so use a
  // distinct slash name and keybind.
  ctx.AddCommand({
    id: "dashboard",
    title: "Model Hub: dashboard",
    group: "Model Hub",
    bind: "mod+shift+u",
    slash: { name: "model-hub" },
    run: async () => {
      const cooldown = model.cooldownSeconds()
      if (cooldown > 0) {
        Toast.Show({ title: "Model Hub", description: `Try again in ${cooldown}s`, variant: "default" })
        return
      }
      await model.refreshHub(true)
      const latest = model.hub()
      if (latest === null) {
        Toast.Show({ title: "Model Hub", description: "Loading usage…", variant: "default" })
        return
      }
      Toast.Show({
        title: "Model Hub",
        description: hubPillText(latest, System.Now()),
        variant: latest.ok === true ? "success" : "default",
      })
    },
  })
}