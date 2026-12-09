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
    /** Whether the synthetic message wakes the session. */
    resume: { type: "boolean" },
    messageID: { type: "string" },
  },
  required: ["sessionID", "resume", "messageID"],
  additionalProperties: false,
} as const

const simulateReport = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    /** Sessions that received the pause-warning synthetic message. */
    warned: { type: "array", items: simulateTarget },
    /** Sessions that received the after-reset ping. */
    restored: { type: "array", items: simulateTarget },
    /** Human-readable action log, e.g. "warn 5h 97%: 1/1 warned". */
    actions: { type: "array", items: { type: "string" } },
    /** Delivery errors, e.g. "warn ses_x (resume=true): session not found". */
    failures: { type: "array", items: { type: "string" } },
  },
  required: ["ok", "warned", "restored", "actions", "failures"],
  additionalProperties: false,
} as const
export const ZaiUsageRpc = Rpc.define({
  id: "zai.usage",
  methods: {
    /** Current usage snapshot; fetched live unless a fresh cached one exists. */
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
          warnActiveWindowMs: { type: "number" },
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
          "warnActiveWindowMs",
          "warnPeriodicMs",
        ],
        additionalProperties: false,
      },
    },
    /**
     * Debug: run the full warning pipeline against a synthetic snapshot
     * (no fetch, no `updated` event). Delivers real synthetic messages to
     * this location's sessions — restrict with targetSessionIDs when
     * testing. clearState resets the dedup state first.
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
          /** Override the resume classification for the warning delivery. */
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
}

export type UsageSnapshot = {
  ok: boolean
  level: string
  windows: UsageWindow[]
  error?: string
  fetchedAt: number
  source?: string
}
