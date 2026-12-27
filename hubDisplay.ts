import type { HubWindow, WindowApplicability } from "./rpc.js"
import { matchesWidgetProvider, widgetProviderIDs } from "./usage.js"

/** GUI-safe Model Hub display helpers (no Intl; shared by Desktop/TUI). */

export type Pace = "ahead" | "even" | "under" | "idle" | "limited" | "unknown"

export function isShortWindow(id: string): boolean {
  return id === "5h" || id === "rolling" || /^\d+h$/.test(id)
}

export function isWeeklyWindow(id: string): boolean {
  return id === "weekly" || /^\d+d$/.test(id)
}

export function ringGlyph(remainingPercent: number): string {
  const value = Math.min(100, Math.max(0, remainingPercent))
  if (value <= 0) return "○"
  if (value < 25) return "◔"
  if (value < 50) return "◑"
  if (value < 75) return "◕"
  return "●"
}

export function paceMarker(pace: Pace): string {
  switch (pace) {
    case "ahead":
      return "↑"
    case "under":
      return "↓"
    case "even":
      return "→"
    case "limited":
      return "✕"
    case "idle":
      return "·"
    default:
      return "?"
  }
}

export function ringWindows(windows: readonly HubWindow[]): { outer: HubWindow | null; inner: HubWindow | null } {
  const coding = windows.filter((window) => window.kind === "coding" && !window.displayOnly)
  const outer = coding.find((window) => window.id === "weekly") ?? coding.find((window) => isWeeklyWindow(window.id)) ?? null
  const inner = coding.find((window) => window.id === "5h" || window.id === "rolling") ?? coding.find((window) => isShortWindow(window.id)) ?? null
  return { outer, inner }
}

type RequiredWindowSource = {
  id: string
  windows: readonly { id: string; kind: string; resetAt: number | null; displayOnly?: boolean }[]
  windowApplicability?: WindowApplicability
}

/**
 * Windows a subscription must report. Only windows the official provider
 * positively established as not applicable (e.g. 5h on a confirmed
 * weekly-only Codex quota) are removed; ambiguous omissions still required.
 */
export function requiredWindowIDs(subscriptionID: string, applicability?: WindowApplicability): string[] {
  const base = subscriptionID === "go" ? ["5h", "weekly", "monthly"] : ["5h", "weekly"]
  if (!applicability || applicability.notApplicable.length === 0) return base
  return base.filter((needed) => !applicability.notApplicable.some((omitted) => (needed === "5h" ? isShortWindow(omitted) : omitted === needed)))
}

/** Required windows that are missing or have no reset time. */
export function missingRequiredWindowIDs(subscription: RequiredWindowSource): string[] {
  return requiredWindowIDs(subscription.id, subscription.windowApplicability).filter(
    (needed) =>
      !subscription.windows.some(
        (window) =>
          (needed === "5h" ? isShortWindow(window.id) : window.id === needed) &&
          window.kind !== "mcp" &&
          !window.displayOnly &&
          window.resetAt !== null,
      ),
  )
}

export function hasRequiredWindows(subscription: RequiredWindowSource): boolean {
  return missingRequiredWindowIDs(subscription).length === 0
}

/* ------------------------------------------------------------------ *
 * Active model -> subscription mapping (Desktop and TUI share this).
 * Provider IDs are the supported model metadata; an explicit configured
 * mapping overrides them, and an unknown model stays unmapped (never a
 * different family's quota as fallback).
 * ------------------------------------------------------------------ */

/** Active model identity as Desktop (providerId/modelId) or TUI (providerID/modelID) exposes it. */
export type ModelIdentity = {
  providerID?: string | null
  providerId?: string | null
  modelID?: string | null
  modelId?: string | null
  variant?: string | null
}

export type NormalizedModelIdentity = {
  providerID: string
  modelID: string | null
  variant: string | null
}

export type SubscriptionMapping = {
  /** Exact provider id -> subscription ids (case-insensitive). An empty list means explicitly unmapped. */
  providers?: Readonly<Record<string, readonly string[]>>
  /** "provider/model" or "provider/model#variant" -> subscription ids. */
  models?: Readonly<Record<string, readonly string[]>>
}

export type ModelSubscriptionOptions = {
  /** The existing providerIDs option (custom Z.AI provider ids). */
  providerIDs?: unknown
  /** Optional configured mapping layered over the provider rules. */
  mapping?: SubscriptionMapping
}

export function normalizedModelIdentity(input?: ModelIdentity | null): NormalizedModelIdentity | null {
  if (!input) return null
  const providerRaw = input.providerID ?? input.providerId ?? ""
  const providerID = typeof providerRaw === "string" ? providerRaw.trim() : ""
  if (!providerID) return null
  const modelRaw = input.modelID ?? input.modelId ?? null
  const modelID = typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : null
  const variantRaw = input.variant ?? null
  const variant = typeof variantRaw === "string" && variantRaw.trim() ? variantRaw.trim() : null
  return { providerID, modelID, variant }
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .map((item) => item.trim())
  return list
}

function subscriptionRecord(raw: unknown): Record<string, readonly string[]> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const out: Record<string, readonly string[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const list = stringList(value)
    if (list !== undefined && key.trim() !== "") out[key.trim()] = list
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Read an optional mapping from plugin options or a mapping object. */
export function readSubscriptionMapping(raw: unknown): SubscriptionMapping | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const nested = record.subscriptionMapping
  const source =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : typeof record.providers === "object" || typeof record.models === "object"
        ? record
        : undefined
  const providers =
    subscriptionRecord(source?.providers) ?? subscriptionRecord(record.providerSubscriptions)
  const models =
    subscriptionRecord(source?.models) ?? subscriptionRecord(record.modelSubscriptions)
  if (!providers && !models) return undefined
  return {
    ...(providers ? { providers } : {}),
    ...(models ? { models } : {}),
  }
}

function lookupSubscription(list: Readonly<Record<string, readonly string[]>> | undefined, key: string): string[] | undefined {
  if (!list) return undefined
  const wanted = key.toLowerCase()
  for (const [candidate, value] of Object.entries(list)) {
    if (candidate.toLowerCase() === wanted) return [...new Set(value.map((id) => id.trim()).filter((id) => id !== ""))]
  }
  return undefined
}

/**
 * Subscriptions responsible for a model: configured model mapping, then
 * configured provider mapping, then known provider metadata. Never guesses a
 * different family for an unknown provider, and never fills a gap from an
 * unrelated subscription.
 */
export function subscriptionsForModel(
  input: ModelIdentity | null | undefined,
  options: ModelSubscriptionOptions = {},
): string[] {
  const model = normalizedModelIdentity(input)
  if (!model) return []
  const provider = model.providerID.toLowerCase()
  const mapping = options.mapping
  if (mapping?.models && model.modelID !== null) {
    const base = `${provider}/${model.modelID.toLowerCase()}`
    const keys = model.variant ? [`${base}#${model.variant.toLowerCase()}`, base] : [base]
    for (const key of keys) {
      const configured = lookupSubscription(mapping.models, key)
      if (configured !== undefined) return configured
    }
  }
  if (mapping?.providers) {
    const configured = lookupSubscription(mapping.providers, provider)
    if (configured !== undefined) return configured
  }
  const providerIDs = widgetProviderIDs(options.providerIDs)
  if (matchesWidgetProvider(provider, providerIDs)) return ["zai"]
  if (provider === "opencode-go") return ["go"]
  if (provider === "openai" || provider === "chatgpt" || provider === "codex" || provider === "chatgpt-codex") return ["gpt"]
  if (provider === "claude-agent" || provider === "anthropic" || provider === "claude") return ["claude"]
  return []
}

export function formatRate(perHour: number | null): string | null {
  if (perHour === null || !Number.isFinite(perHour)) return null
  if (perHour === 0) return "0%/h"
  const abs = Math.abs(perHour)
  if (abs < 0.01) return "<0.01%/h"
  if (abs < 1) return `${perHour.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}%/h`
  if (abs < 10) return `${perHour.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%/h`
  return `${perHour.toFixed(1)}%/h`
}
