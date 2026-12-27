import { hubPillText } from "../../hubFormat.js"
import { readSubscriptionMapping, type ModelIdentity } from "../../hubDisplay.js"
import { buildHubDetails, buildHubHeaderItem, buildHubPillView } from "./hubViews.js"
import { type Ask, type WarningEvent, createUsageModel } from "./model.js"

/**
 * zai-usage — Desktop part (OpenCode Desktop 2.6 and later, the Rune window half).
 *
 * One Model Hub session-header indicator (and one composer pill in the narrow
 * layout) follows the active chat model's subscription; the expanded popover
 * lists every permitted subscription. An unmapped, excluded or unreadable
 * model gets a neutral Model Hub indicator instead of another family's quota.
 * Data is the server part's `zai.usage` RPC; the legacy `zai_usage` tool,
 * warning pipeline and getUsage RPC remain intact for compatibility (D20).
 */

/** Ids within the plugin: `Popover.Toggle` names these, the app the other one. */
const HUB_POPOVER_ID = "model-hub"

export function setup(ctx: WindowContext, ui: UiLibrary): void {
  const Layout = ctx.GetService("Layout")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")
  const Popover = ctx.GetService("Popover")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")
  const System = ctx.GetService("System")

  // Optional provider mapping from the existing options; never a private config read.
  const providerIDs = ctx.options?.providerIDs
  const mapping = readSubscriptionMapping(ctx.options)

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

  /* ---------------- active model ---------------------------------------- */

  function routed(): Session | undefined {
    const session = Sessions.Routed()
    return session === null || session === undefined ? undefined : session
  }

  /** Active model metadata: the composer's selection for the routed session, else the session's model. */
  function modelOf(sessionId: string): ModelIdentity | undefined {
    const session = routed()
    if (session !== undefined && session.id === sessionId) {
      const active = Composer.Model()
      if (active !== null && active !== undefined) {
        return { providerId: active.providerId, modelId: active.modelId, variant: active.variant ?? null }
      }
    }
    const record = Sessions.Get(sessionId)
    if (record === undefined || record === null) return undefined
    return { providerId: record.providerId, modelId: record.modelId }
  }

  function modelKey(sessionId: string): string {
    const active = modelOf(sessionId)
    if (active === undefined) return ""
    return `${active.providerId ?? ""}/${active.modelId ?? ""}#${active.variant ?? ""}`
  }

  /** Where a session's asks go: its location, and the server that owns it. */
  function askFor(sessionId: string, directory: string | undefined): Ask {
    const session = Sessions.Get(sessionId)
    return { directory: directory ?? session?.directory, server: session?.serverId }
  }

  /** The header indicator shows on a session whose timeline is on screen, in the wide layout. */
  function headerOnScreen(sessionId: string | undefined, active: boolean | undefined): boolean {
    return sessionId !== undefined && active === true && !Layout.Narrow()
  }

  /** Whether the header indicator drew at its last render: its key is what the popover hangs from. */
  let headerDrawn = false

  function closeHubIfGone(): void {
    if (!Popover.IsOpen(HUB_POPOVER_ID)) return
    const session = routed()
    const hangs = session !== undefined && headerDrawn && !Layout.Narrow()
    if (!hangs) Popover.Close()
  }
  model.changed.Connect(closeHubIfGone)
  Sessions.RoutedChanged.Connect(closeHubIfGone)

  /**
   * Re-reads the route and active model when the window routes another session,
   * a session changes, or a model is picked; a changed model/route redraws the
   * indicator even without a new quota reading.
   */
  let lastGate: string | undefined
  let lastRoute: string | undefined
  const gating = ctx.CreateSignal()
  function regate(): void {
    const session = routed()
    const route = session?.id
    if (route !== lastRoute) {
      const firstRoute = lastRoute === undefined
      // Another session, or none: nothing of the last one is on screen any more.
      // The first route observation (before any regate fired) keeps the surface
      // the render already showed; a later switch hides the old one.
      lastRoute = route
      if (!firstRoute) {
        model.hide()
        headerDrawn = false
        closeHubIfGone()
      }
    }
    const gate = session === undefined ? "" : `${route}:${modelKey(session.id)}:${session.directory}`
    if (gate === lastGate) return
    lastGate = gate
    gating.Fire()
    closeHubIfGone()
  }
  Sessions.RoutedChanged.Connect(regate)
  Sessions.Changed.Connect(regate)
  Composer.PickerChanged.Connect(regate)

  /* ---------------- session header indicator ----------------------------- */

  ctx.AddSlot({
    id: "model-hub",
    at: "session.header",
    // After the app's own context indicator (order 10).
    order: 20,
    render: (view, props) => {
      const sessionId = props.sessionId
      if (sessionId === undefined || !headerOnScreen(sessionId, props.active)) {
        headerDrawn = false
        model.hide("hub-header")
        // After the frame: a render closes nothing itself.
        task.defer(closeHubIfGone)
        return null
      }
      const at = askFor(sessionId, props.directory)
      model.show("hub-header", `${sessionId}:${at.directory ?? ""}`, at)
      headerDrawn = true
      const key = `model-hub-${sessionId}`
      const version = `${props.compact === true}:${modelKey(sessionId)}:${model.changed.Version()}:${model.clock.Version()}:${I18n.Locale().id}`
      // The memo's key differs from the anchor's: keys are unique within a render.
      return view.Memo(`${key}:item`, version, () =>
        buildHubHeaderItem(ui, model.hub(), System.Now(), {
          key,
          compact: props.compact === true,
          model: modelOf(sessionId),
          providerIDs,
          mapping,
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

  /* ---------------- expanded Hub popover and narrow pill ---------------- */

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

  /** Narrow layout has no header: one hub pill stands in, with the stacked menu. */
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
      return buildHubPillView(model.hub(), System.Now(), modelOf(sessionId), { providerIDs, mapping })
    },
    renderMenu: (view, props) => {
      const at = askFor(props.sessionId, props.directory)
      const version = `${model.changed.Version()}:${model.clock.Version()}:${at.directory ?? ""}:${at.server ?? ""}:${I18n.Locale().id}`
      return view.Memo("model-hub-pill-menu", version, () => buildHubDetails(ui, model, System.Now(), { at, narrow: true }))
    },
  })

  /* ---------------- command --------------------------------------------- */

  // Keyboard-accessible dashboard command; the host owns /usage, so use a
  // distinct slash name and keybind. The old /zai-usage refresh command/alias
  // was removed; the expanded Hub still has its own Refresh button.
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
