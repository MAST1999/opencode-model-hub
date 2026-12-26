import { Rpc } from "@opencode/plugin/rpc"

/**
 * Shared contract between the server part (index.ts) and the TUI part
 * (tui.tsx) of the zai-usage plugin.
 *
 * JSON Schema is used on purpose: it needs no dependencies, so the local
 * plugin directory loads without an install step.
 */

const usageWindow = {
  type: "object",
  properties: {
    /** Stable window id: "5h", "weekly", "monthly", "mcp", or a derived one. */
    id: { type: "string" },
    label: { type: "string" },
    kind: { type: "string", enum: ["coding", "mcp", "other"] },
    /** Percent of the window already consumed, 0-100. */
    usedPercent: { type: "number" },
    /** Percent left before the window resets, 0-100. */
    remainingPercent: { type: "number" },
    /** Epoch milliseconds; null when the API did not report one. */
    resetAt: { type: ["number", "null"] },
    used: { type: ["number", "null"] },
    quota: { type: ["number", "null"] },
    remaining: { type: ["number", "null"] },
  },
  required: [
    "id",
    "label",
    "kind",
    "usedPercent",
    "remainingPercent",
    "resetAt",
    "used",
    "quota",
    "remaining",
  ],
  additionalProperties: false,
} as const

const snapshot = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    /** Plan tier as reported ("lite" | "pro" | "max" | ...), "" when unknown. */
    level: { type: "string" },
    windows: { type: "array", items: usageWindow },
    error: { type: "string" },
    /** Epoch milliseconds of the fetch this snapshot came from. */
    fetchedAt: { type: "number" },
    /** Quota host the snapshot was fetched from (no key material). */
    source: { type: "string" },
    /** Last good reading kept through a failed refresh; never treated as current. */
    stale: { type: "boolean" },
  },
  required: ["ok", "level", "windows", "fetchedAt"],
  additionalProperties: false,
} as const

const warnEvent = {
  type: "object",
  properties: {
    /** "warning" when a threshold was crossed, "restored" after a reset. */
    kind: { type: "string", enum: ["warning", "restored"] },
    title: { type: "string" },
    message: { type: "string" },
  },
  required: ["kind", "title", "message"],
  additionalProperties: false,
} as const

const simulateTarget = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    /** Whether the message started a run in the session (a parent whose
     *  subagent is running, or a forced wake). A session in a run of its
     *  own is steered, never resumed. */
    resume: { type: "boolean" },
    /** Whether the session had work in flight when warned: mid-run, or with a running subagent. */
    working: { type: "boolean" },
    messageID: { type: "string" },
  },
  required: ["sessionID", "resume", "working", "messageID"],
  additionalProperties: false,
} as const

const simulateHeld = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    /** Which notice is held for the session's next run: the crossing's "warning", or the after-reset "restore". */
    notice: { type: "string", enum: ["warning", "restore"] },
    /** Whether the session had work in flight when warned. A held warning
     *  is only ever owed to a session without work in flight. */
    working: { type: "boolean" },
  },
  required: ["sessionID", "notice", "working"],
  additionalProperties: false,
} as const

const simulateReport = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    /** Sessions that received the pause-warning synthetic message. */
    warned: { type: "array", items: simulateTarget },
    /** Sessions that received the after-reset notice — those running at the reset; nobody is woken. */
    restored: { type: "array", items: simulateTarget },
    /** Idle sessions that were written to nothing: owed a notice for their next run. */
    held: { type: "array", items: simulateHeld },
    /** Human-readable action log, e.g. "warn 90% (5h 97%): 1/2 warned, 1 held". */
    actions: { type: "array", items: { type: "string" } },
    /** Delivery errors, e.g. "warn ses_x (resume=true): session not found". */
    failures: { type: "array", items: { type: "string" } },
  },
  required: ["ok", "warned", "restored", "held", "actions", "failures"],
  additionalProperties: false,
} as const
const hubWindow = {
  type: "object",
  properties: {
    ...usageWindow.properties,
    limited: { type: "boolean" },
    startAt: { type: ["number", "null"] },
    elapsedPercent: { type: ["number", "null"] },
    pace: { type: "string", enum: ["ahead", "even", "under", "idle", "limited", "unknown"] },
    displayOnly: { type: "boolean" },
    recentRatePerHour: { type: ["number", "null"] },
    historicalAverageRatePerHour: { type: ["number", "null"] },
    sustainableRatePerHour: { type: ["number", "null"] },
    projectedExhaustAt: { type: ["number", "null"] },
    projectionConfidence: { type: "string", enum: ["none", "low", "medium", "high"] },
    rollingUncertainty: { type: "boolean" },
    rateNote: { type: "string" },
  },
  required: [...usageWindow.required, "limited", "startAt", "elapsedPercent", "pace", "displayOnly", "recentRatePerHour", "historicalAverageRatePerHour", "sustainableRatePerHour", "projectedExhaustAt", "projectionConfidence", "rollingUncertainty"],
  additionalProperties: false,
} as const

const subscriptionSnapshot = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    status: { type: "string", enum: ["ok", "unavailable", "error"] },
    level: { type: "string" },
    windows: { type: "array", items: hubWindow },
    error: { type: "string" },
    fetchedAt: { type: "number" },
    source: { type: "string" },
    stale: { type: "boolean" },
    integration: { type: "string" },
  },
  required: ["id", "name", "status", "level", "windows", "fetchedAt", "source", "stale", "integration"],
  additionalProperties: false,
} as const

const hubSnapshot = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    subscriptions: { type: "array", items: subscriptionSnapshot },
    fetchedAt: { type: "number" },
    error: { type: "string" },
  },
  required: ["ok", "subscriptions", "fetchedAt"],
  additionalProperties: false,
} as const

export const ZaiUsageRpc = Rpc.define({
  id: "zai.usage",
  methods: {
    /** Current usage snapshot; fetched live unless a fresh cached one exists. */
    getHub: {
      input: {
        type: "object",
        properties: { force: { type: "boolean" } },
        additionalProperties: false,
      },
      output: hubSnapshot,
    },
    getUsage: {
      input: {
        type: "object",
        properties: { force: { type: "boolean" } },
        additionalProperties: false,
      },
      output: snapshot,
    },
    /** Effective configuration after merging plugin options. Never returns the key. */
    getConfig: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          providerIDs: { type: "array", items: { type: "string" } },
          quotaURL: { type: "string" },
          apiKeyFound: { type: "boolean" },
          apiKeySource: { type: "string" },
          minIntervalMs: { type: "number" },
          refreshAfterTurn: { type: "boolean" },
          warnEnabled: { type: "boolean" },
          warnThreshold: { type: "number" },
          warnThresholds: { type: "array", items: { type: "number" } },
          warnActiveWindowMs: { type: "number" },
          warnWakeWindowMs: { type: "number" },
          warnPeriodicMs: { type: "number" },
        },
        required: [
          "providerIDs",
          "quotaURL",
          "apiKeyFound",
          "apiKeySource",
          "minIntervalMs",
          "refreshAfterTurn",
          "warnEnabled",
          "warnThreshold",
          "warnThresholds",
          "warnActiveWindowMs",
          "warnWakeWindowMs",
          "warnPeriodicMs",
        ],
        additionalProperties: false,
      },
    },
    /**
     * Debug: run the full warning pipeline against a synthetic snapshot
     * (no fetch, no `updated` event). As live, a session with work in
     * flight is told now — a parent with a running subagent is woken — and
     * an idle one is held for its next run (listed under `held`); the held
     * notice is delivered when that session next starts a run. Delivers
     * real synthetic messages to this location's sessions — restrict with
     * targetSessionIDs when testing. clearState resets the dedup state first.
     */
    simulate: {
      input: {
        type: "object",
        properties: {
          /** usedPercent of the coding window. Default 97. */
          usedPercent: { type: "number" },
          /** usedPercent of the MCP window — must never trigger a warning. Default 4. */
          mcpUsedPercent: { type: "number" },
          /** resetAt epoch ms; null = none. Default now + resetInMs. */
          resetAt: { type: ["number", "null"] },
          /** When resetAt is absent: ms from now until the reset. Default 2h. */
          resetInMs: { type: "number" },
          /** Restrict delivery to these sessions (classification still applies). */
          targetSessionIDs: { type: "array", items: { type: "string" } },
          /** Reset the persisted warn state for this location before evaluating. */
          clearState: { type: "boolean" },
          /** A test tool for throwaway sessions; it moves only a session
           *  with nothing in flight. true forces a wake, idle ones included,
           *  instead of holding them. false wakes nothing: every idle
           *  session is held. A session in a run of its own is always
           *  steered, and a parent with a running subagent is always woken. */
          resume: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: simulateReport,
    },
  },
  events: {
    /** Emitted after every successful or failed fetch, so all TUIs stay in sync. */
    updated: { schema: snapshot },
    /** Emitted when a quota warning was delivered or a warned window reset. */
    warning: { schema: warnEvent },
    /** Emitted after a Model Hub refresh of all subscriptions. */
    hubUpdated: { schema: hubSnapshot },
  },
})

export type UsageWindow = {
  id: string
  label: string
  kind: "coding" | "mcp" | "other"
  usedPercent: number
  remainingPercent: number
  resetAt: number | null
  used: number | null
  quota: number | null
  remaining: number | null
  /** True when the provider reported a hard cap (supported meters only). */
  limited?: boolean
  /** True for display-only windows (ZAI MCP/monthly). */
  displayOnly?: boolean
}

export type UsageSnapshot = {
  ok: boolean
  level: string
  windows: UsageWindow[]
  error?: string
  fetchedAt: number
  source?: string
  stale?: boolean
}

export type HubWindow = UsageWindow & {
  limited: boolean
  startAt: number | null
  elapsedPercent: number | null
  pace: "ahead" | "even" | "under" | "idle" | "limited" | "unknown"
  displayOnly: boolean
  recentRatePerHour: number | null
  /** Historical average burn since window start; used for forecasts, not a sustainable threshold. */
  historicalAverageRatePerHour: number | null
  /** Remaining percent per hour until reset; null when reset is unknown or expired. */
  sustainableRatePerHour: number | null
  projectedExhaustAt: number | null
  projectionConfidence: "none" | "low" | "medium" | "high"
  rollingUncertainty: boolean
  rateNote?: string
}

export type SubscriptionSnapshot = {
  id: string
  name: string
  status: "ok" | "unavailable" | "error"
  level: string
  windows: HubWindow[]
  error?: string
  fetchedAt: number
  source: string
  stale: boolean
  integration: string
}

export type HubSnapshot = {
  ok: boolean
  subscriptions: SubscriptionSnapshot[]
  fetchedAt: number
  error?: string
}
