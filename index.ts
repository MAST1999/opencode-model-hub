import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { ZaiUsageRpc, type UsageSnapshot, type UsageWindow } from "./rpc.js"
import {
  classifyWarnTargets,
  commitRestore,
  commitWarn,
  errorSnapshot,
  evaluateQuota,
  isAuthFailure,
  isQuotaSuccess,
  normalizeWarnState,
  parseQuotaResponse,
  pruneWarnedSession,
  quotaErrorMessage,
  restoreCycleKey,
  restoreDescription,
  restoreMessageID,
  restoreMessageText,
  restoreToast,
  shortHash,
  TARGET_LOOKBACK_MS,
  warnCycleKey,
  warnDescription,
  warnMessageID,
  warnMessageText,
  warnToast,
  type WarnedSession,
  type WarnState,
  type WarnTarget,
} from "./usage.js"

/**
 * zai-usage — server part.
 *
 * Fetches the GLM Coding Plan quota from Z.AI's monitor endpoint
 * (`GET /api/monitor/usage/quota/limit`), caches it, and refreshes it after
 * every finished agent turn. The TUI part renders the snapshot in the
 * sidebar through the `zai.usage` RPC.
 *
 * API key resolution mirrors opencode's own order: plugin options, then
 * environment, then the V2 credential store (opencode.db), then the legacy
 * auth.json mirror, then provider settings from opencode.json(c) —
 * whichever yields a key first wins.
 */

const DEFAULT_PROVIDER_IDS = ["zai-coding-plan", "zhipuai-coding-plan"]
const AUTH_JSON_INTEGRATION_IDS = ["zai-coding-plan", "zhipuai-coding-plan", "zai", "zhipu", "bigmodel"]
const DEFAULT_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit"
const BIGMODEL_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit"

type Options = {
  providerIDs: string[]
  apiKey: string | undefined
  quotaURL: string | undefined
  minIntervalMs: number
  refreshAfterTurn: boolean
  refreshDelayMs: number
  timeoutMs: number
  warnEnabled: boolean
  warnThreshold: number
  warnActiveWindowMs: number
  warnPeriodicMs: number
}

/** A session record as far as the warning pipeline reads it. */
type SessionLike = {
  id: string
  parentID?: string
  model?: { providerID?: string } | null
  time?: { created?: number; updated?: number; busy?: number; idle?: number; archived?: number }
  location?: { directory?: string }
}

/** What the warn pipeline did — surfaced through the simulate RPC. */
type EvaluationReport = {
  actions: string[]
  warned: Array<{ sessionID: string; resume: boolean; messageID: string }>
  restored: Array<{ sessionID: string; resume: boolean; messageID: string }>
  failures: string[]
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function readOptions(raw: Record<string, unknown>): Options {
  const providerIDs = Array.isArray(raw.providerIDs)
    ? raw.providerIDs.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
    : []
  const positive = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
  const percent = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100 ? value : fallback
  return {
    providerIDs: providerIDs.length > 0 ? providerIDs : DEFAULT_PROVIDER_IDS,
    apiKey: asString(raw.apiKey),
    quotaURL: asString(raw.quotaURL),
    minIntervalMs: positive(raw.minIntervalMs, 60_000),
    refreshAfterTurn: raw.refreshAfterTurn !== false,
    refreshDelayMs: positive(raw.refreshDelayMs, 4_000),
    timeoutMs: positive(raw.timeoutMs, 10_000),
    warnEnabled: raw.warnEnabled !== false,
    warnThreshold: percent(raw.warnThreshold, 95),
    warnActiveWindowMs: positive(raw.warnActiveWindowMs, 600_000),
    warnPeriodicMs: positive(raw.warnPeriodicMs, 300_000),
  }
}

function dataDirectory(): string {
  const xdg = process.env.XDG_DATA_HOME
  if (xdg && xdg.trim()) return join(xdg, "opencode")
  return join(homedir(), ".local", "share", "opencode")
}

function quotaURLForBaseURL(baseURL: string | undefined): string | undefined {
  if (!baseURL) return undefined
  try {
    const host = new URL(baseURL).host
    if (host === "open.bigmodel.cn" || host === "bigmodel.cn") return BIGMODEL_QUOTA_URL
    if (host === "api.z.ai" || host === "z.ai") return DEFAULT_QUOTA_URL
  } catch {
    // Not a URL; ignore and fall through.
  }
  return undefined
}

export default Plugin.define({
  id: "zai-usage",
  async setup(ctx) {
    const options = readOptions(ctx.options as Record<string, unknown>)
    const log = (message: string) => console.error(`[zai-usage] ${message}`)

    /* ---------------- key + url resolution ------------------------------ */

    type ResolvedKey = { key: string; source: string }
    let resolvedKey: ResolvedKey | undefined
    let resolvedQuotaURL: string | undefined

    async function readAuthJSON(): Promise<Record<string, unknown>> {
      try {
        return JSON.parse(await readFile(join(dataDirectory(), "auth.json"), "utf8")) as Record<string, unknown>
      } catch {
        return {}
      }
    }

    /**
     * Reads active API-key credentials from the V2 credential store
     * (`opencode.db`). The server runs on Bun or Node ≥ 22.5, so
     * `node:sqlite` covers both; `bun:sqlite` is the fallback. Read-only:
     * a single SELECT, newest entry per integration wins. Any failure
     * (missing module, locked db, unexpected schema) degrades to the next
     * resolution step.
     */
    async function readCredentialDB(): Promise<Map<string, { key: string; updated: number }>> {
      const result = new Map<string, { key: string; updated: number }>()
      type Rows = Array<{ integration_id?: unknown; value?: unknown; active?: unknown; time_updated?: unknown }>
      let rows: Rows | undefined
      try {
        type DatabaseLike = {
          prepare?: (sql: string) => { all: () => unknown[] }
          query?: (sql: string) => { all: () => unknown[] }
          close?: () => void
        }
        let db: DatabaseLike | undefined
        for (const specifier of ["node:sqlite", "bun:sqlite"]) {
          try {
            const module = (await import(specifier)) as { DatabaseSync?: new (path: string) => DatabaseLike; Database?: new (path: string, options?: { readonly?: boolean }) => DatabaseLike }
            if (module.DatabaseSync) db = new module.DatabaseSync(join(dataDirectory(), "opencode.db"))
            else if (module.Database) db = new module.Database(join(dataDirectory(), "opencode.db"), { readonly: true })
            if (db) break
          } catch {
            // Module unavailable or open failed; try the next specifier.
          }
        }
        if (!db) return result
        try {
          const sql = "SELECT integration_id, value, active, time_updated FROM credential WHERE active = 1"
          const statement = typeof db.prepare === "function" ? db.prepare(sql) : typeof db.query === "function" ? db.query(sql) : undefined
          rows = (statement?.all() ?? []) as Rows
        } finally {
          db.close?.()
        }
      } catch {
        return result
      }
      for (const row of rows ?? []) {
        const integrationID = typeof row.integration_id === "string" ? row.integration_id : undefined
        if (!integrationID) continue
        let value: unknown
        try {
          value = JSON.parse(typeof row.value === "string" ? row.value : "{}")
        } catch {
          continue
        }
        const entry = value as { type?: unknown; key?: unknown }
        if (entry.type !== "api" && entry.type !== "key") continue
        const key = asString(entry.key)
        if (!key) continue
        const updated = typeof row.time_updated === "number" ? row.time_updated : 0
        const existing = result.get(integrationID)
        if (!existing || updated >= existing.updated) result.set(integrationID, { key, updated })
      }
      return result
    }

    async function providerSettings(providerID: string): Promise<Record<string, unknown>> {
      try {
        const result = (await ctx.provider.get({ providerID })) as {
          data?: { settings?: Record<string, unknown> }
        }
        return result.data?.settings ?? {}
      } catch {
        return {}
      }
    }

    async function resolveCredentials(): Promise<void> {
      resolvedKey = undefined
      resolvedQuotaURL = options.quotaURL

      if (options.apiKey) {
        resolvedKey = { key: options.apiKey, source: "options" }
      } else {
        for (const name of ["ZAI_API_KEY", "ZAI_CODING_PLAN_API_KEY", "ZHIPU_API_KEY"]) {
          const value = asString(process.env[name])
          if (value) {
            resolvedKey = { key: value, source: `env:${name}` }
            break
          }
        }
      }

      if (!resolvedKey) {
        // The V2 credential store is authoritative: opencode uses its active
        // key over any provider-settings apiKey, and auth.json is only a
        // legacy mirror that can lag behind a rotated credential.
        const credentials = await readCredentialDB()
        for (const id of AUTH_JSON_INTEGRATION_IDS) {
          const key = credentials.get(id)?.key
          if (key) {
            resolvedKey = { key, source: "credential-store" }
            break
          }
        }
      }

      if (!resolvedKey) {
        const auth = await readAuthJSON()
        for (const id of AUTH_JSON_INTEGRATION_IDS) {
          const entry = auth[id] as { type?: string; key?: unknown } | undefined
          if (entry && entry.type === "api") {
            const key = asString(entry.key)
            if (key) {
              resolvedKey = { key, source: "auth.json" }
              break
            }
          }
        }
      }

      for (const providerID of options.providerIDs) {
        const settings = await providerSettings(providerID)
        if (!resolvedKey) {
          const key = asString(settings.apiKey)
          if (key) resolvedKey = { key, source: `provider:${providerID}` }
        }
        resolvedQuotaURL ??= quotaURLForBaseURL(asString(settings.baseURL))
      }
      resolvedQuotaURL ??= DEFAULT_QUOTA_URL
    }

    await resolveCredentials()
    log(`loaded (providers=${options.providerIDs.join(",")} url=${resolvedQuotaURL} key=${resolvedKey?.source ?? "missing"})`)

    /* ---------------- fetching ------------------------------------------ */

    let snapshot: UsageSnapshot | undefined
    let lastFetchAt = 0
    let inFlight: Promise<UsageSnapshot> | undefined
    let lastErrorLogAt = 0

    // The RPC registration is created further below; emits guard on the
    // default no-op until then.
    let emitUpdated: (next: UsageSnapshot) => Promise<void> = async () => {}
    let emitWarning: (payload: { kind: "warning" | "restored"; title: string; message: string }) => Promise<void> =
      async () => {}

    async function fetchOnce(): Promise<UsageSnapshot> {
      const fetchedAt = Date.now()
      if (!resolvedKey) await resolveCredentials()
      if (!resolvedKey) return errorSnapshot("no API key found (options, env, auth.json, provider settings)", fetchedAt, resolvedQuotaURL ?? "")
      const url = resolvedQuotaURL ?? DEFAULT_QUOTA_URL
      try {
        // The monitor endpoint takes the raw key; Bearer is also accepted.
        const response = await fetch(url, {
          method: "GET",
          headers: {
            Authorization: resolvedKey.key,
            Accept: "application/json",
            "Accept-Language": "en-US,en",
          },
          signal: AbortSignal.timeout(options.timeoutMs),
        })
        const payload: unknown = await response.json().catch(() => undefined)
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        if (!isQuotaSuccess(payload)) {
          if (isAuthFailure(payload)) {
            // The cached key may be stale (rotated credential); re-resolve so
            // the next request picks up the current one.
            resolvedKey = undefined
          }
          throw new Error(quotaErrorMessage(payload))
        }
        const parsed = parseQuotaResponse(payload)
        const next: UsageSnapshot = {
          ok: true,
          level: parsed.level,
          windows: parsed.windows,
          fetchedAt,
          source: new URL(url).host,
        }
        return next
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (Date.now() - lastErrorLogAt > 300_000) {
          lastErrorLogAt = Date.now()
          log(`fetch failed: ${message}`)
        }
        return errorSnapshot(message, fetchedAt, url)
      }
    }

    async function getUsage(force: boolean): Promise<UsageSnapshot> {
      if (!force && snapshot && Date.now() - lastFetchAt < options.minIntervalMs) return snapshot
      if (inFlight) return inFlight
      const run = (async () => {
        const next = await fetchOnce()
        lastFetchAt = Date.now()
        snapshot = next
        void emitUpdated(next).catch(() => {})
        // Every successful parse re-evaluates the warn threshold: post-turn
        // refreshes, forced RPC fetches, and the periodic check all flow
        // through here.
        if (next.ok) enqueueEvaluation(next.windows)
        return next
      })()
      inFlight = run.then(
        (value) => {
          inFlight = undefined
          return value
        },
        (error: unknown) => {
          inFlight = undefined
          throw error
        },
      )
      return run
    }

    /* ---------------- quota warnings ------------------------------------- */

    // One plugin instance runs per project location, but plugin storage is
    // shared between instances: key the warn state by this location so each
    // instance warns (and later pings) exactly its own sessions.
    const warnStateKey = `warn-state/${shortHash(ctx.location.directory)}`
    let stateChain: Promise<unknown> = Promise.resolve()

    /** Serializes state tasks (evaluations, prunes) so concurrent fetches
     *  cannot interleave their reads and writes. */
    function enqueueStateTask<T>(task: () => Promise<T>): Promise<T> {
      const run = stateChain.then(task, task)
      stateChain = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    }

    /** Runs the warn pipeline after every successful quota parse. */
    function enqueueEvaluation(windows: UsageWindow[]): void {
      void enqueueStateTask(() => runEvaluation(windows)).catch((error: unknown) =>
        log(`warning evaluation failed: ${error instanceof Error ? error.message : String(error)}`),
      )
    }

    /**
     * Claims a toast server-wide: every location instance evaluates the same
     * crossing, but the human should see ONE toast. Claims live in shared
     * plugin storage (no location prefix) under a per-cycle key; a short
     * random re-read window breaks truly simultaneous claims. Storage
     * failures fail open — a duplicate toast beats a missing one.
     */
    async function claimToast(kind: "warn" | "restore", cycleKey: string): Promise<boolean> {
      const claimKey = `toast-claim/${kind}/${cycleKey}`
      try {
        const existing = await ctx.storage.get(claimKey)
        if (existing !== undefined) return false
        const token = Math.random().toString(36).slice(2, 10)
        await ctx.storage.set(claimKey, { token, at: Date.now() } as never)
        await new Promise((resolve) => setTimeout(resolve, 150 + Math.floor(Math.random() * 250)))
        const stored = (await ctx.storage.get(claimKey)) as { token?: string } | undefined
        return stored?.token === token
      } catch {
        return true
      }
    }

    async function loadWarnState(): Promise<WarnState> {
      try {
        return normalizeWarnState(await ctx.storage.get(warnStateKey))
      } catch {
        return { windows: {} }
      }
    }

    async function saveWarnState(state: WarnState): Promise<void> {
      try {
        await ctx.storage.set(warnStateKey, state as never)
      } catch (error) {
        log(`warn-state write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    async function clearWarnState(): Promise<void> {
      try {
        await ctx.storage.remove(warnStateKey)
      } catch {
        // Removing a missing key is fine.
      }
    }

    /** Sends one synthetic message; the error string when delivery fails. */
    async function sendSynthetic(input: {
      sessionID: string
      messageID: string
      text: string
      description: string
      metadata: Record<string, string | string[]>
      resume: boolean
    }): Promise<string | undefined> {
      try {
        await ctx.session.synthetic({
          sessionID: input.sessionID,
          id: input.messageID,
          text: input.text,
          description: input.description,
          metadata: input.metadata,
          resume: input.resume,
        })
        return undefined
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`synthetic message to ${input.sessionID} failed: ${message}`)
        return message
      }
    }

    /** Sessions of this location, newest first, capped at three pages. */
    async function listLocationSessions(): Promise<SessionLike[]> {
      const sessions: SessionLike[] = []
      let cursor: string | undefined
      for (let page = 0; page < 3; page++) {
        const result = (await ctx.session.list({
          directory: ctx.location.directory,
          limit: 50,
          ...(cursor ? { cursor } : {}),
        })) as { data?: SessionLike[]; cursor?: { next?: string } } | SessionLike[]
        const pageSessions = Array.isArray(result) ? result : (result?.data ?? [])
        for (const session of pageSessions) {
          // Exact match: worktree/subpath sessions belong to their own
          // location's instance.
          if (session.location?.directory === ctx.location.directory && !session.time?.archived) sessions.push(session)
        }
        cursor = Array.isArray(result) ? undefined : result?.cursor?.next ?? undefined
        if (!cursor || pageSessions.length === 0) break
      }
      return sessions
    }

    /** Sessions in this location that use the provider, classified by activity. */
    async function warnTargets(restrict?: string[]): Promise<WarnTarget[]> {
      let sessions: SessionLike[] = []
      try {
        sessions = await listLocationSessions()
      } catch (error) {
        log(`session list failed: ${error instanceof Error ? error.message : String(error)}`)
        return []
      }
      const now = Date.now()
      const candidates = sessions.map((session) => {
        const time = session.time ?? {}
        const lastActivityMs = Math.max(time.updated ?? 0, time.idle ?? 0, time.busy ?? 0, time.created ?? 0)
        return {
          sessionID: session.id,
          parentID: session.parentID ?? null,
          providerID: session.model?.providerID ?? null,
          lastActivityMs,
          running: runningSessions.has(session.id) || (time.busy !== undefined && (time.idle ?? 0) < time.busy),
          seenInEvents: lastExecEventAt.has(session.id),
        }
      })
      let targets = classifyWarnTargets(candidates, {
        providerIDs: options.providerIDs,
        activeWindowMs: options.warnActiveWindowMs,
        now,
      })
      if (restrict) targets = targets.filter((target) => restrict.includes(target.sessionID))
      return targets
    }

    /**
     * The warn pipeline: threshold evaluation with dedup/hysteresis,
     * delivery of synthetic messages to this location's sessions, and the
     * after-reset ping. Warnings commit only after a message landed (no
     * targets means retry on the next fetch); restore pings are consumed
     * per delivered session, and undelivered ones retry via the pending
     * list.
     */
    async function runEvaluation(
      windows: UsageWindow[],
      restrict?: string[],
      resumeOverride?: boolean,
    ): Promise<EvaluationReport> {
      const report: EvaluationReport = { actions: [], warned: [], restored: [], failures: [] }
      if (!options.warnEnabled) return report
      const now = Date.now()
      const previous = await loadWarnState()
      const { actions, state } = evaluateQuota(windows, previous, { warnThreshold: options.warnThreshold, now })
      for (const action of actions) {
        if (action.kind === "restore") {
          const stillOver = windows.filter(
            (window) => window.kind === "coding" && window.id !== action.window.id && window.usedPercent >= options.warnThreshold,
          )
          const text = restoreMessageText(action.window, stillOver, now)
          const description = restoreDescription(action.window)
          const metadata = { plugin: "zai-usage", kind: "quota-restored", window: action.window.id }
          const delivered: WarnedSession[] = []
          await Promise.all(
            action.sessions.map(async (target) => {
              const messageID = restoreMessageID(action.window, target.sessionID)
              const failure = await sendSynthetic({ sessionID: target.sessionID, messageID, text, description, metadata, resume: true })
              if (failure === undefined) {
                delivered.push({ sessionID: target.sessionID, messageID })
                report.restored.push({ sessionID: target.sessionID, messageID, resume: true })
              } else {
                report.failures.push(`restore ${target.sessionID}: ${failure}`)
              }
            }),
          )
          // Resolve the fired restore: delivered sessions are consumed;
          // undelivered ones stay pending and retry on later fetches.
          commitRestore(state, action.window.id, action.sessions, delivered)
          report.actions.push(
            `restore ${action.window.id} (${Math.round(action.window.usedPercent)}%): ${delivered.length}/${action.sessions.length} pinged`,
          )
          log(`quota restored for the ${action.window.id} window; pinged ${delivered.length} session(s)`)
          const toast = restoreToast(action.window, stillOver)
          void emitToastedToast("restore", restoreCycleKey(action.window), { kind: "restored", ...toast }).catch(() => {})
        } else {
          const targets = await warnTargets(restrict)
          const text = warnMessageText(action.windows, now)
          const description = warnDescription(action.windows)
          const metadata = {
            plugin: "zai-usage",
            kind: "quota-warning",
            windows: action.windows.map((window) => window.id),
          }
          const delivered: WarnedSession[] = []
          await Promise.all(
            targets.map(async (target) => {
              const messageID = warnMessageID(action.windows, target.sessionID)
              const resume = resumeOverride ?? target.resume
              const failure = await sendSynthetic({ sessionID: target.sessionID, messageID, text, description, metadata, resume })
              if (failure === undefined) {
                delivered.push({ sessionID: target.sessionID, messageID })
                report.warned.push({ sessionID: target.sessionID, resume, messageID })
              } else {
                report.failures.push(`warn ${target.sessionID} (resume=${resume}): ${failure}`)
              }
            }),
          )
          report.actions.push(
            `warn ${action.windows.map((window) => `${window.id} ${Math.round(window.usedPercent)}%`).join("+")}: ${delivered.length}/${targets.length} warned`,
          )
          if (delivered.length > 0) {
            commitWarn(state, action.windows.map((window) => window.id), delivered, now)
            log(`warned ${delivered.length} session(s): ${description}`)
          }
          // The toast is claimed per cycle and fires even when no session
          // matched — the human should hear about the crossing regardless.
          const toast = warnToast(action.windows, now)
          void emitToastedToast("warn", warnCycleKey(action.windows), { kind: "warning", ...toast }).catch(() => {})
        }
      }
      // Persist even without actions: cycle/lastPercent tracking must
      // survive restarts for rollover detection.
      await saveWarnState(state)
      return report
    }

    /** Claims the toast for a cycle, then emits it to every open TUI. */
    async function emitToastedToast(
      kind: "warn" | "restore",
      cycleKey: string,
      payload: { kind: "warning" | "restored"; title: string; message: string },
    ): Promise<void> {
      if (!(await claimToast(kind, cycleKey))) return
      await emitWarning(payload)
    }

    /* ---------------- refresh after each turn --------------------------- */

    const eventController = new AbortController()
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    // Sessions currently mid-execution (started, no terminal event yet) —
    // these are warned with resume:false so nothing is woken mid-run.
    const runningSessions = new Set<string>()
    // Last execution event per session in this location — the fallback for
    // sessions whose record carries no model provider.
    const lastExecEventAt = new Map<string, number>()

    function scheduleTurnRefresh(): void {
      if (!options.refreshAfterTurn) return
      // Give the billing pipeline a moment to record the turn, and coalesce
      // bursts (parallel subagents finishing together) into one fetch.
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void getUsage(true).catch(() => {})
      }, options.refreshDelayMs)
    }

    async function sessionInThisLocation(sessionID: string): Promise<boolean> {
      try {
        const session = (await ctx.session.get({ sessionID })) as { location?: { directory?: string } } | undefined
        if (!session) return false
        const directory = session.location?.directory
        // Without a directory there is nothing to compare; accept it.
        return !directory || directory === ctx.location.directory
      } catch {
        return false
      }
    }

    void (async () => {
      try {
        const stream = ctx.event.subscribe({
          types: [
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
          ],
          signal: eventController.signal,
        })
        for await (const event of stream) {
          const sessionID = (event.data as { sessionID?: string }).sessionID
          if (!sessionID) continue
          if (event.type === "session.deleted") {
            // Deleted anywhere on the server: drop it from this location's
            // ping targets.
            void enqueueStateTask(async () => {
              const state = await loadWarnState()
              if (pruneWarnedSession(state, sessionID)) await saveWarnState(state)
            }).catch(() => {})
            continue
          }
          if (!(await sessionInThisLocation(sessionID))) continue
          const at = Date.now()
          lastExecEventAt.set(sessionID, at)
          if (lastExecEventAt.size > 1000) {
            for (const [id, seen] of lastExecEventAt) {
              if (at - seen > TARGET_LOOKBACK_MS) lastExecEventAt.delete(id)
            }
          }
          if (event.type === "session.execution.started") {
            runningSessions.add(sessionID)
            continue
          }
          runningSessions.delete(sessionID)
          if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") {
            scheduleTurnRefresh()
          }
        }
      } catch (error) {
        if (!eventController.signal.aborted) {
          log(`event stream ended: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })()

    // Crossings caused by other projects — and the after-reset ping while
    // every warned session is paused — still need a fetch even when no
    // session in this location runs a turn. Zero disables.
    let warnPeriodicTimer: ReturnType<typeof setInterval> | undefined
    if (options.warnEnabled && options.warnPeriodicMs > 0) {
      warnPeriodicTimer = setInterval(() => {
        void getUsage(false).catch(() => {})
      }, options.warnPeriodicMs)
    }

    /* ---------------- RPC ----------------------------------------------- */

    const rpcRegistration = await ctx.rpc.register(ZaiUsageRpc, {
      getUsage: async (input) => {
        const force = (input as { force?: boolean } | undefined)?.force === true
        return getUsage(force)
      },
      getConfig: async () => {
        if (!resolvedKey || Date.now() - lastFetchAt > 3_600_000) {
          // Re-resolve lazily so a rotated credential is picked up without a
          // server restart; keep a known-good key when we have one.
          const previous = resolvedKey
          await resolveCredentials()
          resolvedKey ??= previous
        }
        return {
          providerIDs: options.providerIDs,
          quotaURL: resolvedQuotaURL ?? DEFAULT_QUOTA_URL,
          apiKeyFound: resolvedKey !== undefined,
          apiKeySource: resolvedKey?.source ?? "missing",
          minIntervalMs: options.minIntervalMs,
          refreshAfterTurn: options.refreshAfterTurn,
          warnEnabled: options.warnEnabled,
          warnThreshold: options.warnThreshold,
          warnActiveWindowMs: options.warnActiveWindowMs,
          warnPeriodicMs: options.warnPeriodicMs,
        }
      },
      simulate: async (input) => {
        const request = (input ?? {}) as {
          usedPercent?: number
          mcpUsedPercent?: number
          resetAt?: number | null
          resetInMs?: number
          targetSessionIDs?: string[]
          clearState?: boolean
          resume?: boolean
        }
        const now = Date.now()
        const resetAt =
          typeof request.resetAt === "number"
            ? request.resetAt
            : request.resetAt === null
              ? null
              : now + (typeof request.resetInMs === "number" && request.resetInMs >= 0 ? request.resetInMs : 2 * 3_600_000)
        const clamp = (value: number) => Math.min(100, Math.max(0, value))
        const usedPercent = clamp(typeof request.usedPercent === "number" ? request.usedPercent : 97)
        const mcpUsedPercent = clamp(typeof request.mcpUsedPercent === "number" ? request.mcpUsedPercent : 4)
        const windows: UsageWindow[] = [
          {
            id: "5h",
            label: "5h",
            kind: "coding",
            usedPercent,
            remainingPercent: 100 - usedPercent,
            resetAt,
            used: null,
            quota: null,
            remaining: null,
          },
          {
            id: "mcp",
            label: "MCP",
            kind: "mcp",
            usedPercent: mcpUsedPercent,
            remainingPercent: 100 - mcpUsedPercent,
            resetAt: now + 7 * 86_400_000,
            used: null,
            quota: null,
            remaining: null,
          },
        ]
        const report = await enqueueStateTask(async () => {
          // Inside the chain so a queued evaluation cannot re-save state
          // between the wipe and this run.
          if (request.clearState) await clearWarnState()
          return runEvaluation(
            windows,
            request.targetSessionIDs,
            typeof request.resume === "boolean" ? request.resume : undefined,
          )
        })
        return { ok: true, ...report }
      },
    })

    emitUpdated = async (next) => {
      try {
        await rpcRegistration.events.emit("updated", next as never)
      } catch {
        // The TUI may not be attached; updates are best-effort.
      }
    }

    emitWarning = async (payload) => {
      try {
        await rpcRegistration.events.emit("warning", payload as never)
      } catch {
        // The TUI may not be attached; warning events are best-effort.
      }
    }

    return () => {
      eventController.abort()
      clearTimeout(refreshTimer)
      if (warnPeriodicTimer) clearInterval(warnPeriodicTimer)
    }
  },
})
