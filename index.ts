import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ZaiUsageRpc, type HubSnapshot, type SubscriptionSnapshot, type UsageSnapshot, type UsageWindow } from "./rpc.js"
import { readGptQuota, type GptQuotaResult, type SpawnFn } from "./gpt.js"
import {
  canAttempt,
  recordFailure,
  recordSuccess,
  retryAfterMsOf,
  retryInSeconds,
  type BackoffState,
} from "./backoff.js"
import {
  appendHistory,
  clampPercent,
  decorateSubscription,
  finiteNumber,
  hubToolText,
  isRecord,
  isSamePaceCycle,
  isSamePaceText,
  paceAlertText,
  paceAlerts,
  paceCycleBucket,
  paceWarnKey,
  unavailableSubscription,
  type HistoryPoint,
  type PaceWarnEntry,
  type RawSubscription,
} from "./hub.js"
import {
  catalogFromModelList,
  modelCatalogText,
  parseJSONC,
  recommend,
  recommendationText,
  validateRoutingConfig,
  type CatalogModel,
  type RoutingConfig,
} from "./routing.js"
import {
  DEFAULT_PROVIDER_IDS,
  DEFAULT_WARN_THRESHOLDS,
  classifyWarnTargets,
  commitActivation,
  commitRestore,
  commitWarn,
  errorSnapshot,
  evaluateQuota,
  isAuthFailure,
  isQuotaSuccess,
  normalizeResetTime,
  normalizeWarnState,
  parseQuotaResponse,
  planActivation,
  deliveryOf,
  heldOnListing,
  planRestore,
  pruneWarnedSession,
  quotaErrorMessage,
  restoreCycleKey,
  restoreDescription,
  restoreMessageID,
  restoreMessageText,
  restoreToast,
  sessionRunning,
  shortHash,
  TARGET_LOOKBACK_MS,
  usageToolText,
  warnCycleKey,
  warnDescription,
  warnMessageID,
  warnMessageText,
  warnToast,
  warnWindowFromState,
  type RestoreLive,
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
  warnThresholds: number[]
  warnActiveWindowMs: number
  warnWakeWindowMs: number
  warnPeriodicMs: number
  hubMinIntervalMs: number
  routingConfigPath: string | undefined
  /** Injectable app-server spawner for tests; production uses the fixed local codex binary. */
  gptSpawn: SpawnFn | undefined
}

/** A session record as far as the warning pipeline reads it. */
type SessionLike = {
  id: string
  parentID?: string
  model?: { providerID?: string } | null
  time?: { created?: number; updated?: number; busy?: number; idle?: number; archived?: number }
  location?: { directory?: string }
}

/** What the warn pipeline did — surfaced through the simulate RPC. Every
 *  target is either told now (`warned`, `restored`) or held for its next
 *  run (`held`). */
type EvaluationReport = {
  actions: string[]
  warned: Array<{ sessionID: string; resume: boolean; working: boolean; messageID: string }>
  restored: Array<{ sessionID: string; resume: boolean; working: boolean; messageID: string }>
  held: Array<{ sessionID: string; notice: "warning" | "restore"; working: boolean }>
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
  const activeWindowMs = positive(raw.warnActiveWindowMs, 600_000)
  // Several levels warn several times per cycle (60 then 80). The single
  // warnThreshold option still works, and the default keeps the two crossings.
  const configuredLevels = Array.isArray(raw.warnThresholds)
    ? raw.warnThresholds.filter(
        (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100,
      )
    : []
  const legacyLevel =
    typeof raw.warnThreshold === "number" ? percent(raw.warnThreshold, DEFAULT_WARN_THRESHOLDS[0]) : undefined
  const warnThresholds = [
    ...new Set(
      configuredLevels.length > 0 ? configuredLevels : legacyLevel !== undefined ? [legacyLevel] : DEFAULT_WARN_THRESHOLDS,
    ),
  ].sort((left, right) => left - right)
  return {
    providerIDs: providerIDs.length > 0 ? providerIDs : DEFAULT_PROVIDER_IDS,
    apiKey: asString(raw.apiKey),
    quotaURL: asString(raw.quotaURL),
    minIntervalMs: positive(raw.minIntervalMs, 60_000),
    refreshAfterTurn: raw.refreshAfterTurn !== false,
    refreshDelayMs: positive(raw.refreshDelayMs, 4_000),
    timeoutMs: positive(raw.timeoutMs, 10_000),
    // Legacy fixed-percentage coding warnings are off; ahead-of-pace
    // advisory notices cover every subscription instead.
    warnEnabled: raw.warnEnabled === true,
    warnThresholds,
    warnActiveWindowMs: activeWindowMs,
    // The wake cutoff is separate: warnActiveWindowMs also gates model-less
    // targeting, so widening it would warn more sessions, not just wake them.
    // The opt-in wake window, and the only way the plugin wakes an idle
    // session (D25). 0 by default: an idle session is not written to at the
    // crossing — it is owed the warning and reads it when it next starts a
    // run (D24). Set a window to wake idle sessions at the crossing instead.
    warnWakeWindowMs: positive(raw.warnWakeWindowMs, 0),
    warnPeriodicMs: positive(raw.warnPeriodicMs, 300_000),
    hubMinIntervalMs: positive(raw.hubMinIntervalMs, 60_000),
    routingConfigPath: asString(raw.routingConfigPath),
    gptSpawn: typeof raw.gptSpawn === "function" ? (raw.gptSpawn as SpawnFn) : undefined,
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
    /** Retry-After header of the last failed ZAI response, if any. */
    let zaiRetryAfterMs: number | null = null
    /** Shared ZAI retry state for legacy, hub, UI and tools; owned by getUsage. */
    let zaiBackoff: BackoffState | undefined

    // The RPC registration is created further below; emits guard on the
    // default no-op until then.
    let emitUpdated: (next: UsageSnapshot) => Promise<void> = async () => {}
    let emitWarning: (payload: { kind: "warning" | "restored"; title: string; message: string }) => Promise<void> =
      async () => {}

    async function fetchOnce(): Promise<UsageSnapshot> {
      const fetchedAt = Date.now()
      zaiRetryAfterMs = null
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
          zaiRetryAfterMs = retryAfterMsOf(response.headers.get("retry-after"), Date.now())
          throw new Error(`HTTP ${response.status}`)
        }
        zaiRetryAfterMs = null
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
      const now = Date.now()
      // One in-flight read and one retry state for legacy, hub, UI, tools,
      // post-turn and reset triggers.
      if (inFlight) return inFlight
      if (!force && snapshot && now - lastFetchAt < options.minIntervalMs) return snapshot
      if (!canAttempt(zaiBackoff, now)) {
        if (snapshot?.ok === true) return { ...snapshot, stale: true }
        return errorSnapshot(`Z.AI quota temporarily unavailable; try again in ${retryInSeconds(zaiBackoff, now)}s`, 0, resolvedQuotaURL ?? DEFAULT_QUOTA_URL)
      }
      const run = (async () => {
        const next = await fetchOnce()
        const settledAt = Date.now()
        if (next.ok) {
          zaiBackoff = recordSuccess()
          lastFetchAt = settledAt
          snapshot = next
          void emitUpdated(next).catch(() => {})
          // Every successful parse re-evaluates the warn threshold: post-turn
          // refreshes, forced RPC fetches, and the periodic check all flow
          // through here.
          enqueueEvaluation(next.windows)
          return next
        }
        // Count only real attempts; keep the last good reading with its old
        // fetchedAt and never cache an error as fresh.
        zaiBackoff = recordFailure(zaiBackoff, settledAt, next.error ?? "ZAI fetch failed", zaiRetryAfterMs)
        if (snapshot?.ok === true) return { ...snapshot, stale: true }
        return { ...next, fetchedAt: 0 }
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
    /* ---------------- Model Hub: shared snapshots ------------------------ */

    function stateDirectory(): string {
      const xdg = process.env.XDG_STATE_HOME
      if (xdg && xdg.trim()) return join(xdg, "opencode")
      return join(homedir(), ".local", "state", "opencode")
    }

    /**
     * Local OpenCode service auth for the supported usage limits API. Only the
     * local service URL and password from service.json are read — never a
     * provider OAuth token or API key. The password is never logged.
     */
    async function localServiceAuth(): Promise<{ url: string; authorization: string } | undefined> {
      for (const base of [stateDirectory(), dataDirectory()]) {
        try {
          const parsed = JSON.parse(await readFile(join(base, "service.json"), "utf8")) as {
            url?: unknown
            password?: unknown
          }
          const url = asString(parsed.url)
          const password = asString(parsed.password)
          if (!url || !password) continue
          return {
            url: url.replace(/\/+$/, ""),
            authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          }
        } catch {
          // Try the next known location.
        }
      }
      return undefined
    }

    type LimitsAnswer = {
      /** True when the supported limits API answered successfully; false means a transient fetch failure. */
      ok: boolean
      data?: Record<string, unknown>
      error?: string
      source: string
      retryAfterMs?: number | null
    }

    /**
     * One shared call to OpenCode's supported `/api/experimental/usage/limits`
     * endpoint for Go and (if OpenCode exposes them) ChatGPT/Codex and Gemini.
     * An unauthorized or missing workspace returns an explicit unavailability,
     * never a guessed quota and never a direct call to a provider credential.
     */
    async function fetchSupportedLimits(): Promise<LimitsAnswer> {
      const source = "OpenCode supported /api/experimental/usage/limits"
      const auth = await localServiceAuth()
      if (!auth) return { ok: false, error: "local OpenCode service connection temporarily unavailable", source }
      const path = `/api/experimental/usage/limits?${new URLSearchParams({ "location[directory]": ctx.location.directory }).toString()}`
      try {
        const response = await fetch(`${auth.url}${path}`, {
          method: "GET",
          headers: { Authorization: auth.authorization, Accept: "application/json" },
          signal: AbortSignal.timeout(options.timeoutMs),
        })
        const retryAfterMs = retryAfterMsOf(response.headers.get("retry-after"), Date.now())
        if (response.status === 401) return { ok: false, error: "HTTP 401: not signed in to the supported usage integration", source, retryAfterMs }
        if (!response.ok) return { ok: false, error: `HTTP ${response.status}`, source, retryAfterMs }
        const body: unknown = await response.json().catch(() => undefined)
        if (!isRecord(body)) return { ok: false, error: "unexpected response from usage limits API", source }
        if (body.data === null || body.data === undefined) return { ok: false, error: "no signed-in workspace (data: null)", source }
        if (!isRecord(body.data)) return { ok: false, error: "malformed usage limits payload", source }
        return { ok: true, data: body.data, source }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error), source }
      }
    }

    /** One supported meter -> one display window. */
    function meterToWindow(id: string, label: string, kind: UsageWindow["kind"], meter: unknown): UsageWindow | undefined {
      if (!isRecord(meter)) return undefined
      // A missing or nonfinite percent is incomplete, not 0% used.
      const percent = finiteNumber(meter.percent)
      if (percent === null) return undefined
      const usedPercent = clampPercent(percent)
      return {
        id,
        label,
        kind,
        usedPercent,
        remainingPercent: clampPercent(100 - usedPercent),
        resetAt: normalizeResetTime(meter.resetsAt),
        used: finiteNumber(meter.used),
        quota: finiteNumber(meter.quota),
        remaining: finiteNumber(meter.remaining),
        limited: meter.limited === true,
      }
    }

    function windowsFromMeters(meters: Record<string, unknown>, specs: ReadonlyArray<readonly [string, string, string, UsageWindow["kind"]]>): UsageWindow[] {
      const out: UsageWindow[] = []
      for (const [key, id, label, kind] of specs) {
        if (key in meters) {
          const window = meterToWindow(id, label, kind, meters[key])
          if (window) out.push(window)
        }
      }
      return out
    }

    function goSubscription(answer: LimitsAnswer, now: number): RawSubscription {
      const go = answer.ok ? answer.data?.go : undefined
      if (!isRecord(go)) {
        return unavailableSubscription(
          "go",
          "OpenCode Go",
          answer.ok ? "Go quota unavailable (not signed in)" : `Go quota temporarily unavailable: ${answer.error ?? "request failed"}`,
          answer.source,
          0,
        )
      }
      const windows = windowsFromMeters(go, [
        ["rolling", "5h", "5h", "coding"],
        ["weekly", "weekly", "Weekly", "coding"],
        ["monthly", "monthly", "Monthly", "other"],
      ])
      // Reject incomplete meter sets (missing or nonfinite percent) — never 0% healthy.
      if (windows.length < 3) {
        return unavailableSubscription("go", "OpenCode Go", "Go quota temporarily unavailable (incomplete meters)", answer.source, 0, "error")
      }
      return {
        id: "go",
        name: "OpenCode Go",
        status: "ok",
        level: "",
        windows,
        fetchedAt: now,
        source: answer.source,
        stale: false,
        integration: answer.source,
      }
    }

    /** Independent GPT quota from the official local codex app-server. */
    function gptSubscription(result: GptQuotaResult, now: number): RawSubscription {
      if (!result.ok) {
        return unavailableSubscription("gpt", "ChatGPT / Codex", result.error ?? "GPT quota temporarily unavailable", result.source, 0)
      }
      const windows: UsageWindow[] = result.windows.map((window) => ({
        id: window.id,
        label: window.label,
        kind: window.kind,
        usedPercent: window.usedPercent,
        remainingPercent: clampPercent(100 - window.usedPercent),
        resetAt: window.resetsAtSeconds !== null ? window.resetsAtSeconds * 1000 : null,
        used: null,
        quota: null,
        remaining: null,
        limited: result.ordinaryUsageAllowed === false,
      }))
      return {
        id: "gpt",
        name: "ChatGPT / Codex",
        status: "ok",
        level: "",
        windows,
        fetchedAt: now,
        source: result.source,
        stale: false,
        integration: result.source,
      }
    }

    function geminiSubscription(answer: LimitsAnswer, now: number): RawSubscription {
      const meters = answer.ok ? answer.data?.gemini : undefined
      if (!isRecord(meters)) {
        return unavailableSubscription("gemini", "Gemini", "Gemini quota unavailable", answer.source, 0)
      }
      const windows = windowsFromMeters(meters, [
        ["5h", "5h", "5h", "coding"],
        ["weekly", "weekly", "Weekly", "coding"],
        ["monthly", "monthly", "Monthly", "other"],
      ])
      if (windows.length === 0) return unavailableSubscription("gemini", "Gemini", "Gemini quota unavailable", answer.source, 0, "error")
      return {
        id: "gemini",
        name: "Gemini",
        status: "ok",
        level: "",
        windows,
        fetchedAt: now,
        source: answer.source,
        stale: false,
        integration: answer.source,
      }
    }

    async function zaiSubscription(force: boolean, now: number): Promise<RawSubscription> {
      const current = await getUsage(force)
      if (!current.ok) {
        return unavailableSubscription("zai", "Z.AI Coding Plan", "Z.AI quota unavailable", "Z.AI monitor quota API", 0, "error")
      }
      return {
        id: "zai",
        name: "Z.AI Coding Plan",
        status: "ok",
        level: current.level,
        windows: current.windows,
        fetchedAt: current.fetchedAt,
        source: current.source ?? "",
        stale: current.stale === true,
        integration: "Z.AI monitor quota API",
      }
    }

    /** Keep the last good reading through a failed refresh, marked stale. */
    function mergeStale(fresh: RawSubscription[], previous: SubscriptionSnapshot[] | undefined): RawSubscription[] {
      if (!previous) return fresh
      return fresh.map((sub) => {
        if (sub.status === "ok") return sub
        const last = previous.find((candidate) => candidate.id === sub.id)
        if (!last || last.status !== "ok") return sub
        return { ...last, stale: true, error: sub.error ?? `${sub.status}: last good reading kept`, fetchedAt: last.fetchedAt }
      })
    }

    function pointsFrom(subscriptions: readonly RawSubscription[], now: number): HistoryPoint[] {
      const points: HistoryPoint[] = []
      for (const sub of subscriptions) {
        if (sub.status !== "ok" || sub.stale) continue
        for (const window of sub.windows) {
          if (window.kind === "mcp") continue
          points.push({
            at: now,
            subscriptionID: sub.id,
            windowID: window.id,
            usedPercent: window.usedPercent,
            resetAt: window.resetAt,
            limited: window.limited === true,
          })
        }
      }
      return points
    }

    type HubCache = {
      snapshot: HubSnapshot
      history: HistoryPoint[]
      backoff: Partial<Record<string, BackoffState>>
    }
    let hubCache: HubCache | undefined
    let hubInFlight: Promise<HubSnapshot> | undefined
    let emitHubUpdated: (next: HubSnapshot) => Promise<void> = async () => {}

    /** A provider in backoff keeps its last good reading only as stale, never fresh. */
    function staleOrUnavailable(
      previous: HubCache | undefined,
      id: string,
      state: BackoffState | undefined,
      now: number,
      name: string,
      integration: string,
    ): RawSubscription {
      const hint = state && Number.isFinite(state.nextAt) ? `; try again in ${retryInSeconds(state, now)}s` : ""
      const reason = state ? `${state.reason}${hint}` : "waiting to refresh"
      const last = previous?.snapshot.subscriptions.find((sub) => sub.id === id)
      if (last && last.status === "ok") return { ...last, stale: true, error: reason }
      return unavailableSubscription(id, name, reason, integration, 0)
    }

    async function fetchHubOnce(force: boolean): Promise<{ snapshot: HubSnapshot; history: HistoryPoint[]; backoff: Partial<Record<string, BackoffState>> }> {
      const now = Date.now()
      const previous = hubCache
      const backoff: Partial<Record<string, BackoffState>> = { ...(previous?.backoff ?? {}) }
      const limitsSource = "OpenCode supported /api/experimental/usage/limits"

      // getUsage owns the single ZAI retry state; GPT has its own independent
      // app-server reader; Go/Gemini share the supported limits API answer.
      const limitsDue = canAttempt(backoff.go, now) || canAttempt(backoff.gemini, now)
      const gptDue = canAttempt(backoff.gpt, now)
      const [limits, zai, gptResult] = await Promise.all([
        limitsDue ? fetchSupportedLimits() : Promise.resolve(undefined),
        zaiSubscription(force, now),
        gptDue ? readGptQuota({ spawn: options.gptSpawn, timeoutMs: options.timeoutMs }) : Promise.resolve(undefined),
      ])

      const goSpecs: ReadonlyArray<readonly [string, string]> = [
        ["go", "OpenCode Go"],
        ["gemini", "Gemini"],
      ]
      const derived: RawSubscription[] = []
      for (const [id, name] of goSpecs) {
        if (!limits || !canAttempt(backoff[id], now)) {
          derived.push(staleOrUnavailable(previous, id, backoff[id], now, name, limits?.source ?? limitsSource))
          continue
        }
        const parsed = id === "go" ? goSubscription(limits, now) : geminiSubscription(limits, now)
        if (!limits.ok) {
          backoff[id] = recordFailure(backoff[id], now, parsed.error ?? limits.error ?? "request failed", limits.retryAfterMs ?? null)
          derived.push(staleOrUnavailable(previous, id, backoff[id], now, name, limits.source))
        } else if (parsed.status === "ok") {
          backoff[id] = recordSuccess()
          derived.push(parsed)
        } else {
          const permanent = id !== "go"
          backoff[id] = recordFailure(backoff[id], now, parsed.error ?? "no quota windows", null, permanent)
          derived.push(parsed)
        }
      }

      let gptRaw: RawSubscription
      if (!gptResult || !canAttempt(backoff.gpt, now)) {
        gptRaw = staleOrUnavailable(previous, "gpt", backoff.gpt, now, "ChatGPT / Codex", "Official local codex app-server")
      } else if (gptResult.ok) {
        backoff.gpt = recordSuccess()
        gptRaw = gptSubscription(gptResult, now)
      } else {
        // Independent exponential backoff for GPT; never permanent.
        backoff.gpt = recordFailure(backoff.gpt, now, gptResult.error ?? "GPT quota temporarily unavailable")
        gptRaw = staleOrUnavailable(previous, "gpt", backoff.gpt, now, "ChatGPT / Codex", gptResult.source)
      }

      // Stable order: Z.AI, Go, GPT, Gemini (Gemini hidden in the GUI).
      const raw = mergeStale(
        [zai, ...derived.filter((sub) => sub.id === "go"), gptRaw, ...derived.filter((sub) => sub.id !== "go")],
        previous?.snapshot.subscriptions,
      )
      const history = appendHistory(previous?.history ?? [], pointsFrom(raw, now), now)
      const subscriptions = raw.map((sub) => decorateSubscription(sub, history, now))
      return { snapshot: { ok: subscriptions.some((sub) => sub.status === "ok"), subscriptions, fetchedAt: now }, history, backoff }
    }

    async function getHub(force: boolean): Promise<HubSnapshot> {
      // One in-flight read for every trigger (auto, forced, post-turn, reset, RPC, UI).
      if (hubInFlight) return hubInFlight
      if (!force && hubCache && Date.now() - hubCache.snapshot.fetchedAt < options.hubMinIntervalMs) return hubCache.snapshot
      const run = (async () => {
        const { snapshot, history, backoff } = await fetchHubOnce(force)
        hubCache = { snapshot, history, backoff }
        void emitHubUpdated(snapshot).catch(() => {})
        void enqueueStateTask(() => evaluatePaceAlerts(snapshot)).catch((error: unknown) =>
          log(`pace warning evaluation failed: ${error instanceof Error ? error.message : String(error)}`),
        )
        return snapshot
      })()
      hubInFlight = run.then(
        (value) => {
          hubInFlight = undefined
          return value
        },
        (error: unknown) => {
          hubInFlight = undefined
          throw error
        },
      )
      return run
    }
    /* ---------------- Routing config ------------------------------------- */

    const defaultRoutingPath = join(homedir(), ".config", "opencode", "model-routing.jsonc")
    const bundledExamplePath = fileURLToPath(new URL("./model-routing.example.jsonc", import.meta.url))
    type RoutingState = {
      config: RoutingConfig | null
      errors: string[]
      warnings: string[]
      path: string
      catalog: CatalogModel[] | undefined
      checkedAt: number
    }
    let routingState: RoutingState | undefined

    async function liveCatalog(): Promise<CatalogModel[] | undefined> {
      try {
        const result = (await ctx.model.list()) as { data?: unknown[] } | unknown[]
        const list = Array.isArray(result) ? result : (result?.data ?? [])
        return catalogFromModelList(list)
      } catch (error) {
        log(`live model catalog unavailable: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }

    async function loadRoutingConfig(refresh: boolean = false): Promise<RoutingState> {
      if (!refresh && routingState && Date.now() - routingState.checkedAt < 60_000) return routingState
      const path = options.routingConfigPath ?? defaultRoutingPath
      let text: string | undefined
      let source = path
      try {
        text = await readFile(path, "utf8")
      } catch {
        try {
          text = await readFile(bundledExamplePath, "utf8")
          source = bundledExamplePath
        } catch {
          // No example file shipped; validation will report the missing config.
        }
      }
      const catalog = await liveCatalog()
      if (text === undefined) {
        routingState = { config: null, errors: [`routing config missing at ${path}`], warnings: [], path: source, catalog, checkedAt: Date.now() }
        return routingState
      }
      try {
        const parsed = parseJSONC(text)
        const { valid, errors, warnings, config } = validateRoutingConfig(parsed, catalog)
        if (!valid) log(`routing config invalid (${source}): ${errors.join("; ")}`)
        routingState = { config: valid ? config : null, errors, warnings, path: source, catalog, checkedAt: Date.now() }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`routing config parse failed (${source}): ${message}`)
        routingState = { config: null, errors: [`parse error in ${source}: ${message}`], warnings: [], path: source, catalog, checkedAt: Date.now() }
      }
      return routingState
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
      const runningIDs = new Set(
        sessions.filter((session) => sessionRunning(session.time, runningSessions.has(session.id))).map((session) => session.id),
      )
      const candidates = sessions.map((session) => {
        const time = session.time ?? {}
        const lastActivityMs = Math.max(time.updated ?? 0, time.idle ?? 0, time.busy ?? 0, time.created ?? 0)
        return {
          sessionID: session.id,
          parentID: session.parentID ?? null,
          providerID: session.model?.providerID ?? null,
          lastActivityMs,
          running: runningIDs.has(session.id),
          // A parent waiting on a running subagent has work in flight too:
          // its children are not warned directly, so the pause has to reach
          // the parent for them to stop.
          childrenRunning: sessions.some((other) => other.parentID === session.id && runningIDs.has(other.id)),
          seenInEvents: lastExecEventAt.has(session.id),
        }
      })
      let targets = classifyWarnTargets(candidates, {
        providerIDs: options.providerIDs,
        activeWindowMs: options.warnActiveWindowMs,
        wakeWindowMs: options.warnWakeWindowMs,
        now,
      })
      if (restrict) targets = targets.filter((target) => restrict.includes(target.sessionID))
      return targets
    }

    /**
     * Re-reads a target right before its message goes out (D25). The
     * listing that found the targets can be tens of milliseconds old; a
     * wake must reach only a session that still has a running subagent, a
     * steer only one still in a run of its own, and a session that has
     * since gone idle is held, not written to. Undefined when the session
     * is no longer a target at all — gone, or off the provider.
     */
    async function refreshTarget(target: WarnTarget): Promise<WarnTarget | undefined> {
      try {
        const session = (await ctx.session.get({ sessionID: target.sessionID })) as SessionLike | undefined
        if (!session) {
          log(`warn target ${target.sessionID}: gone when re-read`)
          return undefined
        }
        const at = Date.now()
        const running = sessionRunning(session.time, runningSessions.has(session.id))
        let childrenRunning = false
        if (!running) {
          const children = (await ctx.session.list({ parentID: session.id, limit: 50 })) as { data?: SessionLike[] } | SessionLike[]
          childrenRunning = (Array.isArray(children) ? children : (children?.data ?? [])).some((child) =>
            sessionRunning(child.time, runningSessions.has(child.id)),
          )
        }
        const time = session.time ?? {}
        const lastActivityMs = Math.max(time.updated ?? 0, time.idle ?? 0, time.busy ?? 0, time.created ?? 0)
        return classifyWarnTargets(
          [
            {
              sessionID: session.id,
              parentID: session.parentID ?? null,
              providerID: session.model?.providerID ?? null,
              lastActivityMs,
              running,
              childrenRunning,
              seenInEvents: lastExecEventAt.has(session.id),
            },
          ],
          {
            providerIDs: options.providerIDs,
            activeWindowMs: options.warnActiveWindowMs,
            wakeWindowMs: options.warnWakeWindowMs,
            now: at,
          },
        )[0]
      } catch (error) {
        // Unreadable: held is not an option (its state is unknown), and a
        // send could wake or park blindly — it misses this level, as a
        // failed delivery would, but on the record.
        log(`warn target ${target.sessionID} could not be re-read: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }

    /** Whether a session is mid-run right now, read fresh: tracked by this
     *  instance's events, or busy on its record with no later idle. */
    async function runningNow(sessionID: string): Promise<boolean> {
      try {
        const session = (await ctx.session.get({ sessionID })) as SessionLike | undefined
        return sessionRunning(session?.time, runningSessions.has(sessionID))
      } catch {
        return runningSessions.has(sessionID)
      }
    }

    /** Running and archived flags of a restore's targets, read right before
     *  the notices go out: a running one is told now, every other is owed.
     *  A session that cannot be read counts as idle. A session that only
     *  owes a warning needs no reading: it gets nothing either way. */
    async function liveRestoreState(sessions: WarnedSession[]): Promise<Map<string, RestoreLive>> {
      const live = new Map<string, RestoreLive>()
      await Promise.all(
        sessions
          .filter((entry) => !entry.owed || entry.delivered)
          .map(async (entry) => {
            try {
              const session = (await ctx.session.get({ sessionID: entry.sessionID })) as SessionLike | undefined
              if (!session) return
              live.set(entry.sessionID, {
                running: sessionRunning(session.time, runningSessions.has(entry.sessionID)),
                archived: Boolean(session.time?.archived),
              })
            } catch {
              // Unreadable: the recorded state decides.
            }
          }),
      )
      return live
    }

    /**
     * The warn pipeline: threshold evaluation with dedup/hysteresis,
     * telling this location's sessions, and the after-reset notice. Nothing
     * is written into an idle session (D24) and nobody is woken without a
     * running subagent (D25): a session with work in flight is told at once
     * — a parent with a running child is woken — and an idle one is owed
     * the notice and reads it when it next starts a run (deliverOwed). A
     * warning commits once every target is resolved, told or held (no
     * targets means retry on the next fetch); restore notices are consumed
     * per delivered session, a failed one retries via the pending list, a
     * held one waits for activation.
     */
    async function runEvaluation(
      windows: UsageWindow[],
      restrict?: string[],
      resumeOverride?: boolean,
    ): Promise<EvaluationReport> {
      const report: EvaluationReport = { actions: [], warned: [], restored: [], held: [], failures: [] }
      if (!options.warnEnabled) return report
      const now = Date.now()
      const previous = await loadWarnState()
      const { actions, state } = evaluateQuota(windows, previous, {
        warnThreshold: options.warnThresholds[0],
        warnThresholds: options.warnThresholds,
        now,
      })
      for (const action of actions) {
        if (action.kind === "restore") {
          const stillOver = windows.filter(
            (window) => window.kind === "coding" && window.id !== action.window.id && window.usedPercent >= options.warnThresholds[0],
          )
          const description = restoreDescription(action.window)
          const metadata = { plugin: "zai-usage", kind: "quota-restored", window: action.window.id }
          // Nobody is woken at a reset (D25): a session running now is told
          // at once and reads the notice in its current run; an idle one —
          // whether or not it paused for the warning — is owed the notice
          // for its next run, and one that only owes a warning gets nothing
          // (D24).
          const plan = planRestore(action.sessions, await liveRestoreState(action.sessions))
          const delivered: WarnedSession[] = []
          let told = 0
          const send = async (target: WarnedSession) => {
            const messageID = restoreMessageID(action.window, target.sessionID)
            const failure = await sendSynthetic({
              sessionID: target.sessionID,
              messageID,
              text: restoreMessageText(action.window, stillOver, now),
              description,
              metadata,
              resume: false,
            })
            if (failure === undefined) {
              delivered.push(target)
              told++
              report.restored.push({ sessionID: target.sessionID, messageID, resume: false, working: target.working })
            } else {
              report.failures.push(`restore ${target.sessionID}: ${failure}`)
            }
          }
          await Promise.all(plan.running.map((target) => send(target)))
          for (const target of plan.owed) report.held.push({ sessionID: target.sessionID, notice: "restore", working: target.working })
          // Resolve the fired restore: delivered sessions are consumed;
          // failed ones retry on later fetches, held ones wait for activation.
          commitRestore(state, action.window.id, plan, delivered)
          report.actions.push(
            `restore ${action.window.id} (${Math.round(action.window.usedPercent)}%): woken 0, told ${told}/${plan.running.length} running, held ${plan.owed.length}, dropped ${plan.dropped.length}`,
          )
          log(
            `quota restored for the ${action.window.id} window; woke nobody, told ${told} running, held ${plan.owed.length} for their next run`,
          )
          const toast = restoreToast(action.window, stillOver)
          void emitToastedToast("restore", restoreCycleKey(action.window), { kind: "restored", ...toast }).catch(() => {})
        } else {
          const targets = await warnTargets(restrict)
          const text = warnMessageText(action.windows, now, action.level, options.warnThresholds)
          // A parent woken because its subagent still runs hears why.
          const wokenText = warnMessageText(action.windows, now, action.level, options.warnThresholds, true)
          const description = warnDescription(action.windows)
          const metadata = {
            plugin: "zai-usage",
            kind: "quota-warning",
            windows: action.windows.map((window) => window.id),
          }
          const delivered: WarnedSession[] = []
          const held: WarnedSession[] = []
          await Promise.all(
            targets.map(async (target) => {
              const messageID = warnMessageID(action.windows, target.sessionID, action.level)
              // Held on the listing when nothing in flight is woken here:
              // holding is always safe — a run that started since the
              // listing is told by its own activation (D24). The wake window
              // counts, as it does after the re-read.
              if (heldOnListing(target, resumeOverride)) {
                held.push({ sessionID: target.sessionID, messageID, working: false, delivered: false, owed: true })
                report.held.push({ sessionID: target.sessionID, notice: "warning", working: false })
                return
              }
              // Read again right before sending (D25): a wake goes only to a
              // session that still has a running subagent, a steer only to one
              // still in a run of its own; one that has since gone idle is held.
              const live = await refreshTarget(target)
              if (!live) {
                report.failures.push(`warn ${target.sessionID}: no longer a target when re-read`)
                return
              }
              // A session with work in flight is told as it stands; simulate
              // moves only a session with nothing in flight (deliveryOf).
              const delivery = deliveryOf(live, resumeOverride)
              if (delivery.held) {
                held.push({ sessionID: target.sessionID, messageID, working: false, delivered: false, owed: true })
                report.held.push({ sessionID: target.sessionID, notice: "warning", working: false })
                return
              }
              const failure = await sendSynthetic({
                sessionID: target.sessionID,
                messageID,
                text: delivery.wokenChild ? wokenText : text,
                description,
                metadata,
                resume: delivery.resume,
              })
              if (failure === undefined) {
                delivered.push({ sessionID: target.sessionID, messageID, working: live.working, delivered: true, owed: false })
                report.warned.push({ sessionID: target.sessionID, resume: delivery.resume, working: live.working, messageID })
              } else {
                report.failures.push(`warn ${target.sessionID} (resume=${delivery.resume}): ${failure}`)
              }
            }),
          )
          const warned = action.windows.map((window) => `${window.id} ${Math.round(window.usedPercent)}%`).join("+")
          report.actions.push(`warn ${action.level}% (${warned}): ${delivered.length}/${targets.length} warned, ${held.length} held`)
          if (delivered.length > 0 || held.length > 0) {
            commitWarn(state, action.windows.map((window) => window.id), delivered, held, now, action.level)
            log(`warned ${delivered.length} session(s), held ${held.length} for their next run: ${description}`)
          }
          // The toast is claimed per cycle and fires even when no session
          // matched — the human should hear about the crossing regardless.
          const toast = warnToast(action.windows, now)
          void emitToastedToast("warn", warnCycleKey(action.windows, action.level), { kind: "warning", ...toast }).catch(() => {})
        }
      }
      // Persist even without actions: cycle/lastPercent tracking must
      // survive restarts for rollover detection.
      await saveWarnState(state)
      return report
    }

    /**
     * Delivers what a session is owed at the start of a run (D24): restore
     * notices still in force, then one warning at the highest crossed level.
     * Nothing is written into an idle session; a failed delivery stays owed.
     */
    async function deliverOwed(sessionID: string, startedAt?: number): Promise<void> {
      if (!options.warnEnabled) return
      const state = await loadWarnState()
      const plan = planActivation(state, sessionID, { warnThreshold: options.warnThresholds[0] })
      if (plan.restores.length === 0 && plan.warning === null && plan.expired.length === 0) return
      const now = Date.now()
      const reading = Object.entries(state.windows).map(([id, window]) => warnWindowFromState(id, window))
      const restored: string[] = []
      let warned = false
      let running = true
      for (const { windowID, window } of plan.restores) {
        running = await runningNow(sessionID)
        if (!running) break
        const stillOver = reading.filter((other) => other.id !== windowID && other.usedPercent >= options.warnThresholds[0])
        const messageID = restoreMessageID(window, sessionID)
        const failure = await sendSynthetic({
          sessionID,
          messageID,
          text: restoreMessageText(window, stillOver, now),
          description: restoreDescription(window),
          metadata: { plugin: "zai-usage", kind: "quota-restored", window: windowID },
          resume: false,
        })
        if (failure === undefined) restored.push(windowID)
        else log(`owed restore for ${windowID} to ${sessionID} failed: ${failure}`)
      }
      if (running && plan.warning) {
        running = await runningNow(sessionID)
        if (running) {
          const { windows, level, messageID } = plan.warning
          const failure = await sendSynthetic({
            sessionID,
            messageID,
            text: warnMessageText(windows, now, level, options.warnThresholds),
            description: warnDescription(windows),
            metadata: { plugin: "zai-usage", kind: "quota-warning", windows: windows.map((window) => window.id) },
            resume: false,
          })
          warned = failure === undefined
          if (!warned) log(`owed warning to ${sessionID} failed: ${failure}`)
        }
      }
      if (!running) log(`session ${sessionID} went idle before its owed notices were told; they stay owed`)
      commitActivation(state, plan, { restored, warned })
      await saveWarnState(state)
      const delay = startedAt === undefined ? "" : ` ${Date.now() - startedAt} ms after the run started`
      log(
        `session ${sessionID} started: told ${restored.length} owed restore(s), ${warned ? 1 : 0} owed warning(s), released ${plan.expired.length}${delay}`,
      )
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

    /* ---------------- ahead-of-pace advisory warnings ------------------- */

    const hubWarnStateKey = `hub-warn-state/${shortHash(ctx.location.directory)}`

    type PaceWarnState = { entries: Record<string, PaceWarnEntry> }

    async function loadPaceWarnState(): Promise<PaceWarnState> {
      try {
        const raw = (await ctx.storage.get(hubWarnStateKey)) as { entries?: Record<string, PaceWarnEntry> } | undefined
        const entries: Record<string, PaceWarnEntry> = {}
        const cutoff = Date.now() - 7 * 86_400_000
        for (const [key, value] of Object.entries(raw?.entries ?? {})) {
          if (value && typeof value.at === "number" && value.at >= cutoff) entries[key] = value
        }
        return { entries }
      } catch {
        return { entries: {} }
      }
    }

    async function savePaceWarnState(state: PaceWarnState): Promise<void> {
      try {
        await ctx.storage.set(hubWarnStateKey, state as never)
      } catch {
        // Storage failures fail open; dedup is best-effort.
      }
    }

    /**
     * One actionable ahead-of-pace notice per (session, provider, window,
     * cycle). Persisted dedup survives plugin reloads; reset-second drift,
     * rolling resetAt advancement and repeated/racy fetches never duplicate
     * the same notice. Only a genuine rollover (or changed text) warns again.
     */
    async function evaluatePaceAlerts(snapshot: HubSnapshot): Promise<void> {
      const now = Date.now()
      const state = await loadPaceWarnState()
      let sessions: SessionLike[] = []
      try {
        sessions = await listLocationSessions()
      } catch (error) {
        log(`pace warning session list failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      const runningIDs = new Set(
        sessions.filter((session) => sessionRunning(session.time, runningSessions.has(session.id))).map((session) => session.id),
      )
      const active = sessions.filter((session) => {
        if (session.parentID) return false
        const time = session.time ?? {}
        const lastActivityMs = Math.max(time.updated ?? 0, time.idle ?? 0, time.busy ?? 0, time.created ?? 0)
        const running = runningIDs.has(session.id)
        const childrenRunning = sessions.some((other) => other.parentID === session.id && runningIDs.has(other.id))
        if (!running && !childrenRunning) return false
        return now - lastActivityMs <= options.warnActiveWindowMs
      })
      if (active.length === 0) return

      for (const sub of snapshot.subscriptions) {
        for (const alert of paceAlerts(sub, now)) {
          const { window } = alert
          if (window.resetAt === null || window.startAt === null) continue
          const text = paceAlertText(sub, alert, now)
          const textHash = shortHash(text)
          for (const session of active) {
            const key = paceWarnKey(session.id, sub.id, window)
            const previous = state.entries[key]
            if (isSamePaceCycle(previous, window) || isSamePaceText(previous, text)) continue
            const messageID = `msg_zai-hub-${shortHash(key)}-${paceCycleBucket(window)}-${session.id}`
            const failure = await sendSynthetic({
              sessionID: session.id,
              messageID,
              text,
              description: `[model-hub] ${sub.name} ${window.label || window.id} ${alert.reason}`,
              metadata: { plugin: "zai-usage", kind: "pace-warning", provider: sub.id, window: alert.window.id },
              resume: false,
            })
            if (failure === undefined) {
              state.entries[key] = {
                anchorResetAt: window.resetAt,
                anchorStartAt: window.startAt,
                lastUsedPercent: window.usedPercent,
                lastTextHash: textHash,
                at: now,
              }
            }
          }
        }
      }
      await savePaceWarnState(state)
    }

    /* ---------------- refresh after each turn --------------------------- */

    const eventController = new AbortController()
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    const runningSessions = new Set<string>()
    const lastExecEventAt = new Map<string, number>()

    function scheduleTurnRefresh(): void {
      if (!options.refreshAfterTurn) return
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void getHub(true).catch(() => {})
      }, options.refreshDelayMs)
    }

    async function sessionInThisLocation(sessionID: string): Promise<boolean> {
      try {
        const session = (await ctx.session.get({ sessionID })) as { location?: { directory?: string } } | undefined
        if (!session) return false
        const directory = session.location?.directory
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
            void enqueueStateTask(async () => {
              const state = await loadWarnState()
              if (pruneWarnedSession(state, sessionID)) await saveWarnState(state)
            }).catch(() => {})
            continue
          }
          const eventDirectory = (event as { location?: { directory?: string } }).location?.directory
          const here = eventDirectory ? eventDirectory === ctx.location.directory : await sessionInThisLocation(sessionID)
          if (!here) continue
          const at = Date.now()
          lastExecEventAt.set(sessionID, at)
          if (lastExecEventAt.size > 1000) {
            for (const [id, seen] of lastExecEventAt) {
              if (at - seen > TARGET_LOOKBACK_MS) lastExecEventAt.delete(id)
            }
          }
          if (event.type === "session.execution.started") {
            runningSessions.add(sessionID)
            const startedAt = (event as { created?: number }).created
            void enqueueStateTask(() => deliverOwed(sessionID, typeof startedAt === "number" ? startedAt : undefined)).catch((error: unknown) =>
              log(`owed delivery to ${sessionID} failed: ${error instanceof Error ? error.message : String(error)}`),
            )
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

    let warnPeriodicTimer: ReturnType<typeof setInterval> | undefined
    if (options.warnEnabled && options.warnPeriodicMs > 0) {
      warnPeriodicTimer = setInterval(() => {
        void getHub(false).catch(() => {})
      }, options.warnPeriodicMs)
    }

    /* ---------------- RPC ----------------------------------------------- */

    const rpcRegistration = await ctx.rpc.register(ZaiUsageRpc, {
      getHub: async (input) => {
        const force = (input as { force?: boolean } | undefined)?.force === true
        return getHub(force)
      },
      getUsage: async (input) => {
        const force = (input as { force?: boolean } | undefined)?.force === true
        return getUsage(force)
      },
      getConfig: async () => {
        if (!resolvedKey || Date.now() - lastFetchAt > 3_600_000) {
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
          warnThreshold: options.warnThresholds[0],
          warnThresholds: options.warnThresholds,
          warnActiveWindowMs: options.warnActiveWindowMs,
          warnWakeWindowMs: options.warnWakeWindowMs,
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
          { id: "5h", label: "5h", kind: "coding", usedPercent, remainingPercent: 100 - usedPercent, resetAt, used: null, quota: null, remaining: null },
          { id: "mcp", label: "MCP", kind: "mcp", usedPercent: mcpUsedPercent, remainingPercent: 100 - mcpUsedPercent, resetAt: now + 7 * 86_400_000, used: null, quota: null, remaining: null },
        ]
        const report = await enqueueStateTask(async () => {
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
        // Best-effort.
      }
    }

    emitWarning = async (payload) => {
      try {
        await rpcRegistration.events.emit("warning", payload as never)
      } catch {
        // Best-effort.
      }
    }

    emitHubUpdated = async (next) => {
      try {
        await rpcRegistration.events.emit("hubUpdated", next as never)
      } catch {
        // Best-effort.
      }
    }

    /* ---------------- agent tools ---------------------------------------- */

    await ctx.tool.transform((tool) => {
      tool.add({
        name: "zai_usage",
        description:
          "Read the current Z.AI GLM Coding Plan quota for this location: every window (5h, weekly, MCP) with the percent used and left, its reset time, the plan level, how old the reading is and whether peak pricing applies. Use it before starting large or long tasks, or when deciding whether to pause until a reset. The answer is cached for up to a minute unless force is true.",
        input: {
          type: "object",
          properties: {
            force: { type: "boolean", description: "Fetch a fresh reading instead of the cached one. Default false." },
          },
          additionalProperties: false,
        },
        execute: async (input: unknown) => {
          const force = (input as { force?: boolean } | undefined)?.force === true
          const current = await getUsage(force)
          return {
            content: usageToolText(current),
            metadata: { ok: current.ok, fetchedAt: current.fetchedAt, source: current.source ?? "", stale: current.stale === true },
          }
        },
      })

      tool.add({
        name: "usage_snapshot",
        description:
          "Read a fresh Model Hub quota snapshot across all connected subscriptions (Z.AI Coding Plan, OpenCode Go, ChatGPT/Codex, Gemini): remaining 5h/rolling, weekly and monthly windows with ISO reset times, limited flags, pace, recent and sustainable burn rates, projected exhaustion and explicit unavailability. Unavailable or unmapped subscriptions are never assumed healthy. Use format: 'json' for the full machine-readable snapshot. force defaults to true so agents act on a fresh reading.",
        input: {
          type: "object",
          properties: {
            force: { type: "boolean", description: "Fetch fresh readings instead of the cached snapshot. Default true." },
            format: { type: "string", enum: ["text", "json"], description: "Text summary (default) or the full JSON snapshot for Code Mode." },
          },
          additionalProperties: false,
        },
        execute: async (input: unknown) => {
          const request = (input ?? {}) as { force?: boolean; format?: string }
          const force = request.force !== false
          const current = await getHub(force)
          return {
            content: request.format === "json" ? JSON.stringify(current) : hubToolText(current),
            metadata: {
              ok: current.ok,
              fetchedAt: current.fetchedAt,
              stale: current.subscriptions.some((sub) => sub.stale),
              format: request.format === "json" ? "json" : "text",
            },
          }
        },
      })

      tool.add({
        name: "model_catalog",
        description:
          "List the configured Model Hub models, their strengths, costs, variants and funding subscriptions, plus groups (cheap-strong, strong-thinking, 3d, quality) and per-agent ordered model/group preferences. Validated against the live OpenCode model catalog when available; never assumes an unmapped or unavailable subscription is healthy.",
        input: {
          type: "object",
          properties: {
            provider: { type: "string", description: "Filter to one providerID, e.g. opencode-go." },
            group: { type: "string", description: "Filter to one configured group name." },
          },
          additionalProperties: false,
        },
        execute: async (input: unknown) => {
          const request = (input ?? {}) as { provider?: string; group?: string }
          const state = await loadRoutingConfig()
          if (!state.config) {
            return {
              content: `Model routing config unavailable: ${state.errors.join("; ") || "unknown error"}. Advisory routing disabled; use explicit model overrides.`,
              metadata: { ok: false, path: state.path, errors: state.errors },
            }
          }
          const hub = await getHub(false)
          const filterWarnings: string[] = []
          if (request.group && !(request.group in state.config.groups)) filterWarnings.push(`group "${request.group}" is not in the routing config`)
          if (request.provider && !Object.keys(state.config.models).some((ref) => ref.startsWith(`${request.provider}/`))) {
            filterWarnings.push(`provider "${request.provider}" has no configured models`)
          }
          const text = modelCatalogText(state.config, hub, state.catalog, Date.now(), request)
          const validation = [...state.errors, ...state.warnings, ...filterWarnings]
          return {
            content: validation.length > 0 ? `${text}\nValidation: ${validation.join("; ")}` : text,
            metadata: { ok: true, path: state.path, warnings: state.warnings, errors: state.errors, filterWarnings },
          }
        },
      })

      tool.add({
        name: "model_recommendations",
        description:
          "Get advisory ordered model recommendations for an agent and task from the Model Hub routing config and fresh quota snapshot. Inputs: agent (explore/general/review/orchestrator), capability, complexity (simple/moderate/complex/quality), priority (cheap/balanced/quality), group, model. Returns reasons, alternatives, discouraged models with reasons and the ranking guidance. Advisory only — manual model overrides always win, and no unmapped or failed subscription is assumed healthy.",
        input: {
          type: "object",
          properties: {
            agent: { type: "string", description: "Agent name, e.g. explore, general, review, orchestrator." },
            capability: { type: "string", description: "Task capability such as review, implementation, investigation, 3d, planning." },
            complexity: { type: "string", description: "simple, moderate, complex or quality." },
            priority: { type: "string", description: "cheap, balanced or quality." },
            group: { type: "string", description: "Configured group such as cheap-strong, strong-thinking, 3d, quality." },
            model: { type: "string", description: "Specific model ref to evaluate." },
            force: { type: "boolean", description: "Fetch a fresh quota snapshot before recommending. Default true." },
          },
          additionalProperties: false,
        },
        execute: async (input: unknown) => {
          const request = (input ?? {}) as {
            agent?: string
            capability?: string
            complexity?: string
            priority?: string
            group?: string
            model?: string
            force?: boolean
          }
          const state = await loadRoutingConfig()
          if (!state.config) {
            return {
              content: `Model routing config unavailable: ${state.errors.join("; ") || "unknown error"}. Advisory routing disabled; use explicit model overrides.`,
              metadata: { ok: false, path: state.path, errors: state.errors },
            }
          }
          const force = request.force !== false
          const hub = await getHub(force)
          const result = recommend(
            {
              agent: request.agent,
              capability: request.capability,
              complexity: request.complexity,
              priority: request.priority,
              group: request.group,
              model: request.model,
            },
            state.config,
            hub,
            state.catalog,
          )
          return {
            content: recommendationText(result),
            metadata: {
              ok: true,
              advisoryOnly: true,
              fetchedAt: result.fetchedAt,
              ordered: result.ordered.map((item) => item.model),
              discouraged: result.discouraged.map((item) => item.model),
              warnings: result.warnings,
            },
          }
        },
      })
    })

    return () => {
      eventController.abort()
      clearTimeout(refreshTimer)
      if (warnPeriodicTimer) clearInterval(warnPeriodicTimer)
    }
  },
})
