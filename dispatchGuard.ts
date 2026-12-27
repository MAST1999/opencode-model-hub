/**
 * Pre-dispatch subagent guard.
 *
 * Narrow, conservative enforcement for a real hard limit: a direct
 * `subagent` tool call whose resolved target model maps to a subscription
 * with a fresh, non-stale reading showing a binding window that is
 * `limited` or fully exhausted (remainingPercent <= 0). Pace-only warnings,
 * projections, unknown/stale/incomplete/unavailable readings, policy checks
 * and non-subagent tools never block. No model is ever switched.
 *
 * OpenCode v2's supported tool `execute.before` hook is the only rejection
 * point exposed to server plugins. It sees direct tool calls; Code Mode's
 * `agent()`/`agent.start()` resolve models internally without that hook.
 */
import { bindingWindows, hasRequiredWindows, type HubSnapshot } from "./hub.js"
import { parseModelRef, subscriptionsOf, type RoutingConfig, type PolicyDecision } from "./routing.js"

const PROVIDER_SUBSCRIPTIONS: Record<string, string[]> = {
  "zai-coding-plan": ["zai"],
  "zhipuai-coding-plan": ["zai"],
  "opencode-go": ["go"],
  openai: ["gpt"],
  gemini: ["gemini"],
  google: ["gemini"],
  "claude-agent": ["claude"],
}

/** Normalizes a tool-input model string or Session/Agent Model.Ref object. */
export function modelRefString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = parseModelRef(trimmed)
    if (!parsed) return null
    return `${parsed.providerID}/${parsed.modelID}${parsed.variant ? `#${parsed.variant}` : ""}`
  }
  if (!value || typeof value !== "object") return null
  const ref = value as { providerID?: unknown; id?: unknown; modelID?: unknown; variant?: unknown }
  const providerID = typeof ref.providerID === "string" ? ref.providerID.trim() : ""
  const modelID = typeof ref.id === "string" ? ref.id.trim() : typeof ref.modelID === "string" ? ref.modelID.trim() : ""
  const variant = typeof ref.variant === "string" && ref.variant.trim() ? ref.variant.trim() : null
  if (!providerID || !modelID) return null
  return modelRefString(`${providerID}/${modelID}${variant ? `#${variant}` : ""}`)
}

export type SubagentModelResolution = {
  /** Explicit subagent tool input model, if any. */
  explicit?: unknown
  /** Target agent's configured default model (Agent.Info.model). */
  agentModel?: unknown
  /** Creating session's current model for a new child. */
  sessionModel?: unknown
  /** Existing child session model for a continuation. */
  continuationModel?: unknown
  /** Whether the continuation targets the same agent as the existing child. */
  sameAgent?: boolean
}

/**
 * Mirrors OpenCode's SubagentTool.resolveModel order:
 * explicit tool model > target agent model > creating session model,
 * except a continuation keeps the existing child's model unless the tool
 * explicitly overrides it or switches to a different agent with a model.
 */
export function resolveSubagentModel(input: SubagentModelResolution): string | null {
  const explicit = modelRefString(input.explicit)
  if (explicit) return explicit
  const continuation = modelRefString(input.continuationModel)
  if (continuation) {
    if (input.sameAgent === false) {
      const agent = modelRefString(input.agentModel)
      if (agent) return agent
    }
    return continuation
  }
  return modelRefString(input.agentModel) ?? modelRefString(input.sessionModel)
}

/** Subscription IDs a model is funded by, from routing config first then provider fallback. */
export function inferModelSubscriptions(modelRef: string, config?: RoutingConfig | null): string[] {
  const parsed = parseModelRef(modelRef)
  if (!parsed) return []
  const matches = Object.entries(config?.models ?? {})
    .filter(([key]) => {
      const entry = parseModelRef(key)
      return entry?.providerID === parsed.providerID && entry.modelID === parsed.modelID
    })
    .map(([, model]) => model)
  const configured: string[] = []
  if (matches.length > 0) {
    for (const model of matches) {
      const subs = subscriptionsOf(model)
      for (const id of subs) if (!configured.includes(id)) configured.push(id)
    }
    if (configured.length > 0) return configured
    // Explicitly unknown/quota-unmapped configured models are never guessed.
    if (matches.some((model) => model.quota === "unknown")) return []
  }
  return PROVIDER_SUBSCRIPTIONS[parsed.providerID] ?? []
}

export type DispatchGuardPolicy = {
  subscription(id: string): PolicyDecision
}

export type DispatchGuardInput = {
  modelRef: string
  hub: HubSnapshot
  config?: RoutingConfig | null
  policy?: DispatchGuardPolicy | null
  now?: number
}

export type DispatchGuardDecision =
  | { block: false }
  | {
      block: true
      reason: string
      model: string
      subscriptions: string[]
      windows: string[]
    }

/**
 * Blocks only a known model with a fresh, non-stale, complete reading of its
 * mapped subscription showing an unexpired binding window that is limited or
 * fully exhausted. Everything else fails open (never blocks).
 */
export function checkDispatchGuard(input: DispatchGuardInput): DispatchGuardDecision {
  const now = input.now ?? Date.now()
  const parsed = parseModelRef(input.modelRef)
  if (!parsed) return { block: false }
  const modelRef = `${parsed.providerID}/${parsed.modelID}${parsed.variant ? `#${parsed.variant}` : ""}`
  const subscriptions = inferModelSubscriptions(modelRef, input.config)
  if (subscriptions.length === 0) return { block: false }
  for (const id of subscriptions) {
    if (input.policy && !input.policy.subscription(id).allowed) continue
    const subscription = input.hub.subscriptions.find((candidate) => candidate.id === id)
    if (!subscription || subscription.status !== "ok" || subscription.stale) continue
    if (!hasRequiredWindows(subscription)) continue
    const windows = bindingWindows(subscription.windows, id).filter(
      (window) => window.resetAt === null || window.resetAt > now,
    )
    const blockedWindow = windows.find((window) => window.limited) ?? windows.find((window) => window.remainingPercent <= 0)
    if (!blockedWindow) continue
    const name = subscription.name || id
    const label = blockedWindow.label || blockedWindow.id
    const state = blockedWindow.limited ? "limited" : "fully exhausted"
    const reset = blockedWindow.resetAt !== null ? `, resets ${new Date(blockedWindow.resetAt).toISOString()}` : ""
    const percent = Number.isFinite(blockedWindow.remainingPercent) ? Math.max(0, Math.round(blockedWindow.remainingPercent)) : 0
    return {
      block: true,
      model: modelRef,
      subscriptions: [id],
      windows: [blockedWindow.id],
      reason:
        `Subagent dispatch blocked: model "${modelRef}" uses ${name}, whose ${label} window is ${state} (${percent}% left${reset}). ` +
        "Take a fresh usage_snapshot and choose an eligible model with model_recommendations; no automatic switch was made.",
    }
  }
  return { block: false }
}
