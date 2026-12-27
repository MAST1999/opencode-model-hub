import type { HubSnapshot, UsageSnapshot, UsageWindow } from "../../rpc.js"
import { errorSnapshot, isRpcUnavailable, pendingReset, rpcFailureMessage, windowCycleKey } from "../../usage.js"

/**
 * The Desktop part's data: one reading, kept current the way the TUI keeps its own.
 *
 * Nothing here is reactive. State lives in plain variables of this closure;
 * an event handler or a task fires `changed` when it changes one, and a render
 * puts `changed.Version()` in its memo's version. A render never fires a
 * signal — that asks for the redraw that runs it (DECISIONS.md D20).
 */

/** The server part's RPC, and the method and events the window uses. */
const RPC_ID = "zai.usage"
const RPC_GET_USAGE = "getUsage"
const RPC_GET_HUB = "getHub"
const EVENT_PREFIX = "rpc.zai.usage."
const EVENT_HUB_UPDATED = EVENT_PREFIX + "hubUpdated"

/** How often an indicator on screen asks again (D5). */
const PERIODIC_REFRESH_S = 5 * 60
/** How often time-derived text redraws while one shows: age, peak, a reset that became "now". */
const CLOCK_TICK_S = 30
/** Waits before asking again while the location is still loading its plugins. */
const UNAVAILABLE_RETRY_S = [1, 2, 4, 8]
/** Client-side exponential backoff so a failing RPC never becomes a UI retry loop. */
const CLIENT_BACKOFF_INITIAL_MS = 30_000
const CLIENT_BACKOFF_MAX_MS = 15 * 60_000
function nextClientBackoff(failures: number, now: number): { failures: number; nextAt: number } {
  const count = Math.max(1, failures)
  return { failures: count, nextAt: now + Math.min(CLIENT_BACKOFF_MAX_MS, CLIENT_BACKOFF_INITIAL_MS * Math.pow(2, count - 1)) }
}
/**
 * Follow-ups of a forced re-ask that still showed the old cycle: 15 s after the
 * first ask, 45 s after the second, 120 s after the third; then it waits for the
 * next reading. The quota API can take a moment to roll a window over.
 */
const RESET_CHASE_S = [15, 45, 120]

/** Where an ask goes. The location is the call's option, not part of its input. */
export type Ask = { directory?: string; server?: string }

/** Independent surfaces for the legacy Z.AI widget and the Model Hub.
 *  Sharing "header"/"pill" between them made legacy hide() wipe the hub's
 *  presence on every redraw, causing an infinite show/hide RPC loop. */
export type Surface = "legacy-header" | "legacy-pill" | "hub-header" | "hub-pill"

/** The payload of the server part's `warning` event. */
export type WarningEvent = { kind: "warning" | "restored"; title: string; message: string }

export type UsageModel = {
  /** Fires whenever something a render reads changed: a reading, an ask starting or ending, the failure of the last ask. Its version belongs in a memo's. */
  readonly changed: ScriptSignal<any[]>
  /** Fires every 30 s while an indicator is on screen. */
  readonly clock: ScriptSignal<any[]>
  /** The latest reading; null before the first. */
  snapshot(): UsageSnapshot | null
  /** The latest Model Hub reading across all subscriptions. */
  hub(): HubSnapshot | null
  /** Why the last hub ask failed while a good reading stayed on screen. */
  hubRefreshError(): string | undefined
  /** True while a hub ask is on its way. */
  hubRefreshing(): boolean
  /** Seconds left on the manual/auto refresh cooldown; 0 when a refresh is allowed. */
  cooldownSeconds(): number
  /** Asks the server part for the hub snapshot. */
  refreshHub(force: boolean, at?: Ask): Promise<void>
  /** True while an ask is on its way. Overlapping asks each count, so the first to end does not report idle. */
  refreshing(): boolean
  /** Why the last ask failed while a good reading stayed on screen; the next reading clears it. */
  refreshError(): string | undefined
  /** An indicator came on screen, or shows another session: it reads at once and counts towards the cadence. */
  show(surface: Surface, key: string, at: Ask): void
  /** An indicator went away; without one, every indicator did. */
  hide(surface?: Surface): void
  /** Whether an indicator is on screen. */
  shown(): boolean
  /** Asks the server part. `at` names the location and the server to ask; without one it asks where the last indicator to come on screen runs. */
  refresh(force: boolean, at?: Ask): Promise<void>
  /** A reading the server part pushed. Events arrive from every location and one may lag, so the newer of it and the one on screen stays. */
  accept(next: UsageSnapshot): void
}

type Shown = { key: string; at: Ask }

/** A forced re-ask waiting on a reset: how many asks it made, and when its next one is due (`undefined` once its follow-ups are spent). */
type Chase = { id: string; cycle: string; asks: number; due: number | undefined }

function isSnapshot(value: unknown): value is UsageSnapshot {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.ok === "boolean" &&
    typeof record.level === "string" &&
    Array.isArray(record.windows) &&
    typeof record.fetchedAt === "number"
  )
}

function isHubSnapshot(value: unknown): value is HubSnapshot {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.ok === "boolean" && Array.isArray(record.subscriptions) && typeof record.fetchedAt === "number"
}

function isWarning(value: unknown): value is WarningEvent {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    (record.kind === "warning" || record.kind === "restored") &&
    typeof record.title === "string" &&
    typeof record.message === "string"
  )
}

/** The message of anything a call threw on the way. */
function messageOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) return String((error as { message: unknown }).message)
  return String(error)
}

export function createUsageModel(ctx: WindowContext, hooks: { onWarning: (warning: WarningEvent) => void }): UsageModel {
  const Server = ctx.GetService("Server")
  const System = ctx.GetService("System")
  const changed = ctx.CreateSignal<any[]>()
  const clock = ctx.CreateSignal<any[]>()

  let snapshot: UsageSnapshot | null = null
  let hub: HubSnapshot | null = null
  /** Asks in flight. */
  let inFlight = 0
  /** Hub asks in flight. */
  let hubInFlight = 0
  /** Why the last ask failed while a good reading stayed on screen. */
  let refreshError: string | undefined
  let hubRefreshError: string | undefined
  /** Client backoff for the legacy and hub RPCs; dedups auto, forced, post-turn and reset triggers. */
  let legacyBackoff = { failures: 0, nextAt: 0 }
  let hubBackoff = { failures: 0, nextAt: 0 }
  /** Each surface has its own presence and location; hiding one never hides another. */
  const surfaces: Partial<Record<Surface, Shown>> = {}
  /** Where the session of the last indicator to come on screen runs: the location its asks name. */
  let ask: Ask | undefined
  let chase: Chase | undefined
  let chaseTimer: TaskHandle | undefined
  let cadenceTimer: TaskHandle | undefined
  let disposed = false

  const shown = (): boolean => Object.keys(surfaces).length > 0
  const legacyShown = (): boolean => Object.keys(surfaces).some((surface) => surface === "legacy-header" || surface === "legacy-pill")
  const hubShown = (): boolean => Object.keys(surfaces).some((surface) => surface === "hub-header" || surface === "hub-pill")
  const cooldownSeconds = (): number => Math.max(0, Math.ceil((hubBackoff.nextAt - System.Now()) / 1000))

  function cancel(handle: TaskHandle | undefined): void {
    if (handle === undefined) return
    try {
      task.cancel(handle)
    } catch {
      // Already settled.
    }
  }

  /** Waits on the host clock. A half that is going away does not need the answer. */
  async function pause(seconds: number): Promise<void> {
    try {
      await task.wait(seconds)
    } catch {
      // Disposal ended the wait.
    }
  }

  /** A reading arrived, from an ask or an event: the newer of it and the one on screen stays. */
  function accept(next: UsageSnapshot): void {
    const replaced = snapshot === null || next.fetchedAt >= snapshot.fetchedAt
    if (replaced) snapshot = next
    changed.Fire()
    if (replaced) reschedule()
  }

  /**
   * Asks the server part. `at` names the location to ask: the location is the call's
   * option, not part of its input. Without one the server picks its default.
   */
  async function refresh(force: boolean, at: Ask | undefined = ask): Promise<void> {
    const started = System.Now()
    if (started < legacyBackoff.nextAt) return
    inFlight += 1
    changed.Fire()
    try {
      for (let attempt = 0; ; attempt++) {
        let answer: ServerResponse
        try {
          answer = await Server.RpcAsync(RPC_ID, RPC_GET_USAGE, { force }, at === undefined ? {} : at)
        } catch (error) {
          // A failure on the way: the transport, or a call the app refused.
          answer = { ok: false, status: 0, text: "", error: messageOf(error) }
        }
        if (disposed) return
        const output: unknown = answer.json === undefined ? undefined : answer.json.output
        if (answer.ok && isSnapshot(output)) {
          refreshError = undefined
          legacyBackoff = { failures: 0, nextAt: 0 }
          accept(output)
          return
        }
        // A location answers rpc.unavailable while it loads its plugins; the first ask for a
        // cold one is always answered so (a known limit, see DECISIONS.md).
        if (!isRpcUnavailable(answer) || attempt >= UNAVAILABLE_RETRY_S.length) {
          legacyBackoff = nextClientBackoff(legacyBackoff.failures + 1, System.Now())
          // A good reading stays on screen through a failed ask; the popover then says so.
          if (snapshot?.ok !== true) accept(errorSnapshot(rpcFailureMessage(answer), System.Now(), ""))
          else {
            refreshError = rpcFailureMessage(answer)
            changed.Fire()
          }
          return
        }
        await pause(UNAVAILABLE_RETRY_S[attempt])
        if (disposed) return
      }
    } finally {
      inFlight -= 1
      if (!disposed) changed.Fire()
    }
  }


  /** A Model Hub reading arrived, from an ask or an event. */
  function acceptHub(next: HubSnapshot): void {
    hub = next
    hubRefreshError = undefined
    changed.Fire()
  }

  /** Asks the server part for the hub snapshot, keeping the last good reading on failure. */
  async function refreshHub(force: boolean, at: Ask | undefined = ask): Promise<void> {
    const started = System.Now()
    if (started < hubBackoff.nextAt) return
    hubInFlight += 1
    changed.Fire()
    try {
      for (let attempt = 0; ; attempt++) {
        let answer: ServerResponse
        try {
          answer = await Server.RpcAsync(RPC_ID, RPC_GET_HUB, { force }, at === undefined ? {} : at)
        } catch (error) {
          answer = { ok: false, status: 0, text: "", error: messageOf(error) }
        }
        if (disposed) return
        const output: unknown = answer.json === undefined ? undefined : answer.json.output
        if (answer.ok && isHubSnapshot(output)) {
          hubRefreshError = undefined
          hubBackoff = { failures: 0, nextAt: 0 }
          acceptHub(output)
          return
        }
        if (!isRpcUnavailable(answer) || attempt >= UNAVAILABLE_RETRY_S.length) {
          hubBackoff = nextClientBackoff(hubBackoff.failures + 1, System.Now())
          if (hub === null) acceptHub({ ok: false, subscriptions: [], fetchedAt: 0, error: rpcFailureMessage(answer) })
          else {
            hubRefreshError = rpcFailureMessage(answer)
            changed.Fire()
          }
          return
        }
        await pause(UNAVAILABLE_RETRY_S[attempt])
        if (disposed) return
      }
    } finally {
      hubInFlight -= 1
      if (!disposed) changed.Fire()
    }
  }
  /** The forced re-ask fell due: count it, set its next follow-up, and ask. */
  function fireChase(): void {
    chaseTimer = undefined
    if (disposed || chase === undefined) return
    chase.asks += 1
    const followUp = RESET_CHASE_S[chase.asks]
    chase.due = followUp === undefined ? undefined : System.Now() + followUp * 1000
    // Forced: the server's cache may still hold the reading from before the reset.
    void refresh(true)
  }

  /**
   * Plans the forced re-ask over again: after every reading, and whenever an indicator
   * comes or goes. The chase is needed because the server's periodic check does not run
   * when `warnPeriodicMs` is 0 or warnings are off (D20): `pendingReset` names the
   * earliest reset later than the fetch itself, and the re-ask waits `RESET_SETTLE_MS`
   * past it. Timers are armed by a due time, never by a delay: this runs again at every
   * reading, and a delay would move with it.
   */
  function reschedule(): void {
    cancel(chaseTimer)
    chaseTimer = undefined
    if (!shown() || !legacyShown()) return
    const current = snapshot
    if (current === null || !current.ok) return
    const now = System.Now()
    const watched = chase === undefined ? undefined : current.windows.find((window) => window.id === chase?.id)
    // The chase ends once the window reports another cycle.
    if (chase !== undefined && (watched === undefined || windowCycleKey(watched) !== chase.cycle)) chase = undefined
    if (chase === undefined) {
      const pending = pendingReset(current.windows, current.fetchedAt, now)
      if (pending === undefined) return
      chase = { id: pending.window.id, cycle: windowCycleKey(pending.window), asks: 0, due: now + pending.delayMs }
    }
    if (chase.due === undefined) return
    chaseTimer = task.delay(Math.max(0, chase.due - now) / 1000, fireChase)
  }

  /** Keeps the reading fresh while something shows it; the timer ends when the last indicator goes. */
  function syncCadence(): void {
    if (!shown()) {
      cancel(cadenceTimer)
      cadenceTimer = undefined
      return
    }
    if (cadenceTimer !== undefined) return
    cadenceTimer = task.delay(PERIODIC_REFRESH_S, () => {
      cadenceTimer = undefined
      if (disposed || !shown()) return
      if (legacyShown()) void refresh(false)
      if (hubShown()) void refreshHub(false)
      syncCadence()
    })
  }

  /**
   * Called on every redraw while an indicator is on screen. Only the first call for a
   * session changes anything: an indicator that came on screen, or shows another
   * session, reads at once and counts towards the cadence.
   */
  function show(surface: Surface, key: string, at: Ask): void {
    const current = surfaces[surface]
    surfaces[surface] = { key, at }
    if (current !== undefined && current.key === key) return
    ask = at
    syncCadence()
    reschedule()
    // Only the surface that transitioned asks its own RPC, so Z.AI (two
    // surfaces) and non-Z.AI (hub only) each make one ask per transition.
    const reading = at
    const isHub = surface === "hub-header" || surface === "hub-pill"
    task.defer(() => {
      if (disposed || !shown()) return
      if (isHub) void refreshHub(false, reading)
      else void refresh(false, reading)
    })
  }

  function hide(surface?: Surface): void {
    const wasShown = shown()
    if (surface === undefined) {
      for (const key of Object.keys(surfaces) as Surface[]) delete surfaces[key]
    } else delete surfaces[surface]
    if (wasShown === shown()) return
    syncCadence()
    reschedule()
  }

  // One subscription: the host owns the event connection, across a server restart too.
  Server.OnEvent(EVENT_PREFIX).Connect((event) => {
    if (event.type === EVENT_PREFIX + "updated") {
      if (!isSnapshot(event.data)) return
      // Readings arrive for the location the window asks about; another server's are not ours.
      const server = ask?.server
      if (server !== undefined && event.serverId !== server) return
      if (event.data.ok) refreshError = undefined
      accept(event.data)
    } else if (event.type === EVENT_HUB_UPDATED) {
      if (!isHubSnapshot(event.data)) return
      const server = ask?.server
      if (server !== undefined && event.serverId !== server) return
      acceptHub(event.data)
    } else if (event.type === EVENT_PREFIX + "warning" && isWarning(event.data)) {
      // Quota warnings arrive as events, so every open window shows the toast.
      hooks.onWarning(event.data)
    }
  })

  // The server went away and came back: read again by itself, and let a later refresh reach it.
  Server.Connected.Connect((up) => {
    if (!up || disposed) return
    changed.Fire()
    if (shown()) {
      if (legacyShown()) void refresh(false)
      if (hubShown()) void refreshHub(false)
    }
  })

  // A calm clock for time-derived text, as the TUI's ticker: one redraw every 30 s while an indicator shows.
  task.spawn(async () => {
    while (!disposed) {
      await pause(CLOCK_TICK_S)
      if (!disposed && shown()) clock.Fire()
    }
  })

  ctx.Disposing.Connect(() => {
    disposed = true
    cancel(chaseTimer)
    cancel(cadenceTimer)
  })

  return {
    changed,
    clock,
    snapshot: () => snapshot,
    hub: () => hub,
    refreshing: () => inFlight > 0,
    refreshError: () => refreshError,
    hubRefreshError: () => hubRefreshError,
    hubRefreshing: () => hubInFlight > 0,
    cooldownSeconds,
    refreshHub,
    show,
    hide,
    shown,
    refresh,
    accept,
  }
}