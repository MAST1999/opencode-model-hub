import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { bindingWindows, hasRequiredWindows, headroomOf, missingRequiredWindowIDs, type HubSnapshot } from "./hub.js"
import {
  DEFAULT_NEAR_PEAK_MINUTES,
  mergePeakPartials,
  parsePeakPartial,
  peakStatusAt,
  projectExhaustionWithPeak,
  resolvePeakSchedule,
  effectiveRemainingPercent,
  type PeakPartial,
  type PeakSchedule,
  type PeakStatus,
} from "./peakEval.js"
import type { PeakSummary } from "./rpc.js"

/**
 * Advisory model routing — loaded from ~/.config/opencode/model-routing.jsonc
 * (falling back to model-routing.example.jsonc).
 *
 * No provider priorities, fixed percentage thresholds or review special
 * cases: ordinary agent model/group preference order, capability, cost and
 * catalog status decide the ranking. Only real availability safeguards
 * (unavailable, stale, incomplete, limited or fully exhausted quotas) make a
 * candidate ineligible. Ahead-of-pace quota warnings are advisory notices to
 * sessions, never automatic demotion or blocking.
 */

export type RoutingModel = {
  id: string
  providerSubscriptions: string[]
  modelSubscriptions: string[]
  cost: "cheap" | "moderate" | "premium" | "free" | string
  variants: string[]
  strengths: string[]
  weaknesses: string[]
  effort?: string
  notes?: string
  discouraged?: string
  /**
   * Explicit unknown-quota fallback. With no subscriptions the model is always
   * explicitly unknown (usable when allowed, never assumed healthy). With
   * providerSubscriptions/modelSubscriptions (e.g. Claude), a healthy reading
   * is used; partial, stale or unavailable readings fall back to unknown,
   * while limited or exhausted readings still block.
   */
  quota?: "unknown"
  /** Resolved peak schedule for this model (provider default + model overrides), or false when disabled. */
  peak?: PeakSchedule | false
}

/**
 * Folder/global restrictions, always applied as a hard intersection with the
 * provider and model universe. allowProviders/allowModels null means "no
 * allowlist set"; an empty array allows nothing. denyModels entries may pin a
 * variant (provider/model#variant); allowModels entries are provider/model.
 */
export type RoutingRestrictions = {
  allowProviders: string[] | null
  denyProviders: string[]
  allowModels: string[] | null
  denyModels: string[]
  /** True when an invalid restrictions block or local rules file failed closed. */
  failClosed: boolean
}

export type RoutingPeakConfig = {
  nearPeakMinutes: number
  providers: Record<string, PeakSchedule>
}

export type RoutingConfig = {
  version: number
  models: Record<string, RoutingModel>
  groups: Record<string, string[]>
  agents: Record<string, { models: string[]; groups: string[] }>
  restrictions: RoutingRestrictions
  /** Explicit folder opt-in for reading Claude Code statusLine usage; default false. */
  claudeUsage: boolean
  /** Global near-peak warning window and resolved per-provider schedule defaults. */
  peak: RoutingPeakConfig
}

export type PolicyDecision = { allowed: boolean; reason?: string }

/** Minimal gate used by recommendations; policy.ts builds the full effective policy. */
export type RecommendationPolicy = {
  provider(providerID: string): PolicyDecision
  model(ref: string): PolicyDecision
  subscription(subscriptionID: string): PolicyDecision
  summary?: string[]
  restrictions?: RoutingRestrictions
  sources?: string[]
  warnings?: string[]
}

export type CatalogModel = {
  id: string
  providerID: string
  modelID: string
  variants: string[]
  status?: string
  /** False when the live catalog has disabled the model. */
  enabled?: boolean
  cost?: { input?: number; output?: number } | null
}

export type ModelValidation = {
  found: boolean
  variantFound: boolean | null
  providerID: string
  modelID: string
  variant: string | null
  catalogCost: number | null
}

export type RecommendationInput = {
  agent?: string
  capability?: string
  complexity?: string
  priority?: string
  group?: string
  model?: string
}

export type RecommendedModel = {
  model: string
  providerID: string
  modelID: string
  variant: string | null
  subscriptions: string[]
  headroom: number | null
  cost: string
  groups: string[]
  reason: string
  alternatives: string[]
  /** "unknown" when the model is explicitly allowed with no usage adapter. */
  quotaStatus: "known" | "unknown"
  /** Peak schedule status at evaluation time; unknown is never treated as off-peak. */
  peak?: PeakStatus
  /** Remaining quota expressed in off-peak-equivalent work at the current rate (null when unknown). */
  effectiveHeadroom?: number | null
}

export type DiscouragedModel = { model: string; reason: string }

export type Recommendation = {
  advisoryOnly: boolean
  policyVersion: number
  fetchedAt: number
  ageSeconds: number
  input: RecommendationInput
  ordered: RecommendedModel[]
  discouraged: DiscouragedModel[]
  alternatives: string[]
  policySummary: string[]
  warnings: string[]
}

export const DEFAULT_CONFIG_PATH = "~/.config/opencode/model-routing.jsonc"

const REF_PATTERN = /^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)(?:#([a-zA-Z0-9._-]+))?$/

export function parseModelRef(ref: string): { providerID: string; modelID: string; variant: string | null } | null {
  const match = REF_PATTERN.exec(ref.trim())
  if (!match) return null
  return { providerID: match[1], modelID: match[2], variant: match[3] ?? null }
}

/** JSONC: remove line and block comments and trailing commas outside strings. */
export function parseJSONC(text: string): unknown {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const next = text[i + 1]
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (char === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
      continue
    }
    out += char
  }
  // Remove trailing commas with the same string awareness: a comma inside a
  // string (e.g. "notes": "a, }") must survive untouched.
  let cleaned = ""
  let inCleanString = false
  let cleanEscaped = false
  for (let i = 0; i < out.length; i++) {
    const char = out[i]
    if (inCleanString) {
      cleaned += char
      if (cleanEscaped) cleanEscaped = false
      else if (char === "\\") cleanEscaped = true
      else if (char === '"') inCleanString = false
      continue
    }
    if (char === '"') {
      inCleanString = true
      cleaned += char
      continue
    }
    if (char === ",") {
      let look = i + 1
      while (look < out.length && /\s/.test(out[look])) look++
      if (out[look] === "}" || out[look] === "]") continue
    }
    cleaned += char
  }
  return JSON.parse(cleaned) as unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim()) : []
}

const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9._-]+$/

export function emptyRestrictions(): RoutingRestrictions {
  return { allowProviders: null, denyProviders: [], allowModels: null, denyModels: [], failClosed: false }
}

export function cloneRestrictions(restrictions: RoutingRestrictions): RoutingRestrictions {
  return {
    allowProviders: restrictions.allowProviders === null ? null : [...restrictions.allowProviders],
    denyProviders: [...restrictions.denyProviders],
    allowModels: restrictions.allowModels === null ? null : [...restrictions.allowModels],
    denyModels: [...restrictions.denyModels],
    failClosed: restrictions.failClosed,
  }
}

function validateRestrictionList(
  value: unknown,
  field: string,
  kind: "provider" | "model" | "allowModel",
  errors: string[],
): string[] | undefined {
  if (!Array.isArray(value)) {
    errors.push(`restrictions.${field} must be an array of strings`)
    return undefined
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      errors.push(`restrictions.${field}: entries must be non-empty strings`)
      continue
    }
    const text = item.trim()
    if (kind === "provider") {
      if (!PROVIDER_ID_PATTERN.test(text)) {
        errors.push(`restrictions.${field}: invalid provider ID "${text}"`)
        continue
      }
    } else {
      const parsed = parseModelRef(text)
      if (!parsed) {
        errors.push(`restrictions.${field}: invalid model ref "${text}" (expected provider/model or provider/model#variant)`)
        continue
      }
      if (kind === "allowModel") {
        if (parsed.variant !== null) {
          errors.push(`restrictions.${field}: allowModels entries must be provider/model without #variant; use denyModels for variant-specific denials`)
          continue
        }
        if (!out.includes(`${parsed.providerID}/${parsed.modelID}`)) out.push(`${parsed.providerID}/${parsed.modelID}`)
        continue
      }
    }
    if (!out.includes(text)) out.push(text)
  }
  return out
}

/**
 * Parses and validates one restrictions block. Unknown fields, wrong types
 * and malformed provider/model IDs are errors: callers fail closed.
 */
export function parseRestrictions(raw: unknown, where = "restrictions"): { valid: boolean; errors: string[]; restrictions: RoutingRestrictions } {
  const restrictions = emptyRestrictions()
  const errors: string[] = []
  if (raw === undefined) return { valid: true, errors, restrictions }
  if (!isRecord(raw)) {
    return { valid: false, errors: [`${where} must be an object`], restrictions }
  }
  const allowedKeys = new Set(["allowProviders", "denyProviders", "allowModels", "denyModels"])
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) errors.push(`${where}.${key}: unknown restriction field`)
  }
  if (raw.allowProviders !== undefined) {
    restrictions.allowProviders = validateRestrictionList(raw.allowProviders, "allowProviders", "provider", errors) ?? null
  }
  if (raw.denyProviders !== undefined) {
    restrictions.denyProviders = validateRestrictionList(raw.denyProviders, "denyProviders", "provider", errors) ?? []
  }
  if (raw.allowModels !== undefined) {
    restrictions.allowModels = validateRestrictionList(raw.allowModels, "allowModels", "allowModel", errors) ?? null
  }
  if (raw.denyModels !== undefined) {
    restrictions.denyModels = validateRestrictionList(raw.denyModels, "denyModels", "model", errors) ?? []
  }
  return { valid: errors.length === 0, errors, restrictions }
}

function intersectNullable(left: string[] | null, right: string[] | null): string[] | null {
  if (left === null) return right === null ? null : [...right]
  if (right === null) return [...left]
  return left.filter((item) => right.includes(item))
}

function unionRestrictions(left: readonly string[], right: readonly string[]): string[] {
  const out = [...left]
  for (const item of right) if (!out.includes(item)) out.push(item)
  return out
}

/** Layers add restrictions monotonically: allowlists intersect and denylists union. */
export function mergeRestrictions(base: RoutingRestrictions, next: RoutingRestrictions): RoutingRestrictions {
  return {
    allowProviders: intersectNullable(base.allowProviders, next.allowProviders),
    denyProviders: unionRestrictions(base.denyProviders, next.denyProviders),
    allowModels: intersectNullable(base.allowModels, next.allowModels),
    denyModels: unionRestrictions(base.denyModels, next.denyModels),
    failClosed: base.failClosed || next.failClosed,
  }
}

/** Validates a parsed routing config, optionally against the live model catalog. */
export function validateRoutingConfig(
  raw: unknown,
  catalog?: readonly CatalogModel[],
): { valid: boolean; errors: string[]; warnings: string[]; config: RoutingConfig | null } {
  const errors: string[] = []
  const warnings: string[] = []
  if (!isRecord(raw)) return { valid: false, errors: ["routing config must be an object"], warnings, config: null }
  if (raw.version !== 1) errors.push(`version must be 1 (got ${JSON.stringify(raw.version)})`)
  if (raw.policy !== undefined) warnings.push("policy settings are ignored; remove the 'policy' block from model-routing.jsonc")
  const parsedRestrictions = parseRestrictions(raw.restrictions)
  errors.push(...parsedRestrictions.errors)
  if (raw.claudeUsage !== undefined && typeof raw.claudeUsage !== "boolean") {
    errors.push(`claudeUsage must be a boolean (got ${JSON.stringify(raw.claudeUsage)})`)
  }

  const catalogByRef = new Map<string, CatalogModel>()
  for (const item of catalog ?? []) catalogByRef.set(`${item.providerID}/${item.modelID}`, item)
  const checkRef = (ref: string, where: string): ModelValidation | null => {
    const parsed = parseModelRef(ref)
    if (!parsed) {
      errors.push(`${where}: invalid model ref "${ref}" (expected provider/model#variant)`)
      return null
    }
    if (catalog) {
      const found = catalogByRef.get(`${parsed.providerID}/${parsed.modelID}`)
      if (!found) {
        warnings.push(`${where}: "${ref}" is not in the live model catalog`)
        return { found: false, variantFound: null, ...parsed, catalogCost: null }
      }
      if (found.enabled === false) warnings.push(`${where}: "${ref}" is disabled in the live catalog`)
      if (found.status === "deprecated") warnings.push(`${where}: "${ref}" is deprecated in the live catalog`)
      const variantFound = parsed.variant === null ? true : found.variants.includes(parsed.variant)
      if (!variantFound) warnings.push(`${where}: variant "${parsed.variant}" is not listed for "${parsed.providerID}/${parsed.modelID}"`)
      return { found: true, variantFound, ...parsed, catalogCost: found.cost?.input ?? null }
    }
    return { found: true, variantFound: null, ...parsed, catalogCost: null }
  }

  // Peak schedules: top-level defaults/providers first, then per-model overrides.
  let nearPeakMinutes = DEFAULT_NEAR_PEAK_MINUTES
  const providerPeakPartials: Record<string, PeakPartial> = {}
  const providerPeaks: Record<string, PeakSchedule> = {}
  if (raw.peak !== undefined) {
    if (!isRecord(raw.peak)) {
      errors.push("peak must be an object")
    } else {
      for (const key of Object.keys(raw.peak)) {
        if (key !== "nearPeakMinutes" && key !== "providers") errors.push(`peak.${key}: unknown peak field`)
      }
      if (raw.peak.nearPeakMinutes !== undefined) {
        const value = raw.peak.nearPeakMinutes
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10080) {
          errors.push("peak.nearPeakMinutes must be a number 0-10080")
        } else nearPeakMinutes = Math.floor(value)
      }
      if (raw.peak.providers !== undefined) {
        if (!isRecord(raw.peak.providers)) errors.push("peak.providers must be an object")
        else {
          for (const [providerID, value] of Object.entries(raw.peak.providers)) {
            if (!PROVIDER_ID_PATTERN.test(providerID)) {
              errors.push(`peak.providers.${providerID}: invalid provider ID`)
              continue
            }
            const parsed = parsePeakPartial(value, `peak.providers.${providerID}`)
            errors.push(...parsed.errors)
            if (parsed.valid) {
              providerPeakPartials[providerID] = parsed.partial
              const resolved = resolvePeakSchedule(parsed.partial, nearPeakMinutes, `peak.providers.${providerID}`)
              errors.push(...resolved.errors)
              if (resolved.schedule) providerPeaks[providerID] = resolved.schedule
            }
          }
        }
      }
    }
  }

  const resolveModelPeak = (providerID: string, value: unknown, where: string): PeakSchedule | false | undefined => {
    if (value === undefined) {
      return providerPeaks[providerID] ? { ...providerPeaks[providerID], days: [...providerPeaks[providerID].days] } : undefined
    }
    if (value === false) return false
    const parsed = parsePeakPartial(value, `${where}.peak`)
    errors.push(...parsed.errors)
    if (!parsed.valid) return undefined
    const merged = mergePeakPartials(providerPeakPartials[providerID], parsed.partial)
    const resolved = resolvePeakSchedule(merged, nearPeakMinutes, `${where}.peak`)
    errors.push(...resolved.errors)
    return resolved.schedule
  }

  const models: Record<string, RoutingModel> = {}
  if (!isRecord(raw.models)) errors.push("models must be an object")
  else {
    for (const [ref, value] of Object.entries(raw.models)) {
      const parsed = checkRef(ref, `models.${ref}`)
      if (!parsed || !isRecord(value)) {
        if (isRecord(value) === false) errors.push(`models.${ref} must be an object`)
        continue
      }
      const providerSubscriptions = stringArray(value.providerSubscriptions)
      const modelSubscriptions = stringArray(value.modelSubscriptions)
      const quota = value.quota
      if (quota !== undefined && quota !== "unknown") {
        errors.push(`models.${ref}.quota: expected "unknown" when set (got ${JSON.stringify(quota)})`)
      }
      if (quota !== "unknown" && providerSubscriptions.length === 0 && modelSubscriptions.length === 0) {
        warnings.push(`models.${ref}: no providerSubscriptions or modelSubscriptions; it will never be assumed healthy`)
      }
      const peak = resolveModelPeak(parsed.providerID, value.peak, `models.${ref}`)
      models[ref] = {
        id: ref,
        providerSubscriptions,
        modelSubscriptions,
        cost: typeof value.cost === "string" ? value.cost : "moderate",
        variants: stringArray(value.variants),
        strengths: stringArray(value.strengths),
        weaknesses: stringArray(value.weaknesses),
        effort: typeof value.effort === "string" ? value.effort : undefined,
        notes: typeof value.notes === "string" ? value.notes : undefined,
        discouraged: typeof value.discouraged === "string" ? value.discouraged : undefined,
        quota: quota === "unknown" ? "unknown" : undefined,
        peak,
      }
    }
  }

  const groups: Record<string, string[]> = {}
  if (isRecord(raw.groups)) {
    for (const [name, list] of Object.entries(raw.groups)) {
      const refs = stringArray(list)
      for (const ref of refs) {
        checkRef(ref, `groups.${name}`)
        if (!(ref in models)) warnings.push(`groups.${name}: "${ref}" has no entry in models`)
      }
      groups[name] = refs
    }
  } else errors.push("groups must be an object")

  const agents: Record<string, { models: string[]; groups: string[] }> = {}
  if (isRecord(raw.agents)) {
    for (const [name, value] of Object.entries(raw.agents)) {
      if (!isRecord(value)) {
        errors.push(`agents.${name} must be an object`)
        continue
      }
      const agentModels = stringArray(value.models)
      const agentGroups = stringArray(value.groups)
      for (const ref of agentModels) {
        checkRef(ref, `agents.${name}.models`)
        if (!(ref in models)) warnings.push(`agents.${name}.models: "${ref}" has no entry in models`)
      }
      for (const group of agentGroups) if (!(group in groups)) errors.push(`agents.${name}.groups: unknown group "${group}"`)
      agents[name] = { models: agentModels, groups: agentGroups }
    }
  } else errors.push("agents must be an object")

  const config: RoutingConfig = {
    version: 1,
    models,
    groups,
    agents,
    restrictions: parsedRestrictions.restrictions,
    claudeUsage: raw.claudeUsage === true,
    peak: { nearPeakMinutes, providers: providerPeaks },
  }
  return { valid: errors.length === 0, errors, warnings, config: errors.length === 0 ? config : null }
}


export type RoutingLayer = { path: string; raw: unknown; required?: boolean }

export type MergedRouting = {
  valid: boolean
  config: RoutingConfig | null
  errors: string[]
  warnings: string[]
  sources: string[]
  failClosed: boolean
}

/**
 * Deterministic merge of routing layers, lowest precedence first:
 * - models: each provider/model entry shallow-merges, later fields win;
 * - groups: later layer replaces a group list;
 * - agents: later layer replaces only the fields it specifies;
 * - restrictions: stack monotonically (allowlists intersect, denylists union,
 *   any invalid restrictions block fails closed).
 */
export function mergeRoutingLayers(layers: readonly RoutingLayer[], catalog?: readonly CatalogModel[]): MergedRouting {
  const errors: string[] = []
  const warnings: string[] = []
  const sources = layers.map((layer) => layer.path)
  let fatal = false
  let failClosed = false
  let restrictions = emptyRestrictions()
  let claudeUsage = false
  let mergedPeak: unknown
  const mergedModels: Record<string, unknown> = {}
  const mergedGroups: Record<string, unknown> = {}
  const mergedAgents: Record<string, unknown> = {}

  for (const layer of layers) {
    const where = layer.path || "routing layer"
    if (!isRecord(layer.raw)) {
      errors.push(`${where}: routing config must be an object`)
      fatal = true
      continue
    }
    const raw = layer.raw
    if (raw.version !== undefined && raw.version !== 1) {
      errors.push(`${where}: version must be 1 (got ${JSON.stringify(raw.version)})`)
      fatal = true
    } else if (layer.required && raw.version !== 1) {
      errors.push(`${where}: version must be 1 (got ${JSON.stringify(raw.version)})`)
      fatal = true
    }
    if (raw.policy !== undefined) warnings.push(`${where}: policy settings are ignored; use restrictions instead`)
    if (raw.claudeUsage !== undefined) {
      if (typeof raw.claudeUsage !== "boolean") {
        errors.push(`${where}: claudeUsage must be a boolean (got ${JSON.stringify(raw.claudeUsage)})`)
        fatal = true
      } else {
        claudeUsage = raw.claudeUsage
      }
    }

    if (raw.peak !== undefined) {
      if (!isRecord(raw.peak)) {
        errors.push(`${where}: peak must be an object`)
        fatal = true
      } else {
        const current = isRecord(mergedPeak) ? mergedPeak : {}
        const nextPeak: Record<string, unknown> = { ...current }
        for (const [key, value] of Object.entries(raw.peak)) {
          if (key === "providers" && isRecord(value)) {
            const providers: Record<string, unknown> = isRecord(current.providers) ? { ...current.providers } : {}
            for (const [providerID, providerValue] of Object.entries(value)) {
              const previous = providers[providerID]
              providers[providerID] = isRecord(previous) && isRecord(providerValue) ? { ...previous, ...providerValue } : providerValue
            }
            nextPeak.providers = providers
          } else if (key === "providers") {
            nextPeak.providers = value
          } else {
            nextPeak[key] = value
          }
        }
        mergedPeak = nextPeak
      }
    }

    const parsed = parseRestrictions(raw.restrictions, `${where}: restrictions`)
    if (!parsed.valid) {
      errors.push(...parsed.errors)
      failClosed = true
    } else {
      restrictions = mergeRestrictions(restrictions, parsed.restrictions)
    }

    if (raw.models !== undefined) {
      if (!isRecord(raw.models)) {
        errors.push(`${where}: models must be an object`)
        fatal = true
      } else {
        for (const [ref, value] of Object.entries(raw.models)) {
          if (!isRecord(value)) {
            errors.push(`${where}: models.${ref} must be an object`)
            fatal = true
            continue
          }
          const previous = mergedModels[ref]
          if (isRecord(previous)) {
            const mergedValue: Record<string, unknown> = { ...previous, ...value }
            // Nested peak overrides merge field-by-field; false still disables.
            if (isRecord(previous.peak) && isRecord(value.peak)) mergedValue.peak = { ...previous.peak, ...value.peak }
            mergedModels[ref] = mergedValue
          } else {
            mergedModels[ref] = { ...value }
          }
        }
      }
    } else if (layer.required) {
      errors.push(`${where}: models must be an object`)
      fatal = true
    }

    if (raw.groups !== undefined) {
      if (!isRecord(raw.groups)) {
        errors.push(`${where}: groups must be an object`)
        fatal = true
      } else {
        for (const [name, list] of Object.entries(raw.groups)) mergedGroups[name] = list
      }
    } else if (layer.required) {
      errors.push(`${where}: groups must be an object`)
      fatal = true
    }

    if (raw.agents !== undefined) {
      if (!isRecord(raw.agents)) {
        errors.push(`${where}: agents must be an object`)
        fatal = true
      } else {
        for (const [name, value] of Object.entries(raw.agents)) {
          if (!isRecord(value)) {
            errors.push(`${where}: agents.${name} must be an object`)
            fatal = true
            continue
          }
          const previous = mergedAgents[name]
          mergedAgents[name] = isRecord(previous) ? { ...previous, ...value } : { ...value }
        }
      }
    } else if (layer.required) {
      errors.push(`${where}: agents must be an object`)
      fatal = true
    }
  }

  const mergedRaw = {
    version: 1,
    models: mergedModels,
    groups: mergedGroups,
    agents: mergedAgents,
    claudeUsage,
    ...(mergedPeak !== undefined ? { peak: mergedPeak } : {}),
  }
  const validated = validateRoutingConfig(mergedRaw, catalog)
  errors.push(...validated.errors)
  warnings.push(...validated.warnings)
  if (fatal || !validated.valid || !validated.config) {
    return { valid: false, config: null, errors, warnings, sources, failClosed }
  }
  const config: RoutingConfig = {
    ...validated.config,
    restrictions: { ...restrictions, failClosed: failClosed || restrictions.failClosed },
    claudeUsage,
  }
  return { valid: true, config, errors, warnings, sources, failClosed }
}

export type LoadedRouting = {
  config: RoutingConfig | null
  errors: string[]
  warnings: string[]
  path: string
  sources: string[]
  failClosed: boolean
}

export type LoadRoutingOptions = {
  globalPath?: string
  examplePath?: string
  homeDir?: string
  catalog?: readonly CatalogModel[]
}

/** Candidate routing files for a directory: global base then ancestor .opencode rules, outer -> inner. */
export function routingConfigPaths(directory: string, options: LoadRoutingOptions = {}): string[] {
  const home = options.homeDir ?? homedir()
  const globalPath = options.globalPath ?? join(home, ".config", "opencode", "model-routing.jsonc")
  const paths = [resolve(globalPath)]
  const ancestors: string[] = []
  let current = resolve(directory)
  for (;;) {
    ancestors.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const dir of ancestors) {
    const candidate = resolve(join(dir, ".opencode", "model-routing.jsonc"))
    if (!paths.includes(candidate)) paths.push(candidate)
  }
  return paths
}

/**
 * Loads routing rules for one working directory:
 * ~/.config/opencode/model-routing.jsonc (falling back to the bundled example)
 * then every ancestor .opencode/model-routing.jsonc from outermost to nearest.
 * Parse errors or invalid local rules fail closed. Callers pass a directory;
 * nothing is cached globally, so sibling sessions never share rules.
 */
export async function loadRoutingConfigForDirectory(directory: string, options: LoadRoutingOptions = {}): Promise<LoadedRouting> {
  const home = options.homeDir ?? homedir()
  const globalPath = options.globalPath ?? join(home, ".config", "opencode", "model-routing.jsonc")
  const errors: string[] = []
  let basePath = resolve(globalPath)
  let baseText: string | undefined
  try {
    baseText = await readFile(basePath, "utf8")
  } catch {
    if (options.examplePath) {
      try {
        baseText = await readFile(options.examplePath, "utf8")
        basePath = options.examplePath
      } catch {
        // reported below
      }
    }
  }
  if (baseText === undefined) {
    return {
      config: null,
      errors: [`routing config missing at ${globalPath}`],
      warnings: [],
      path: basePath,
      sources: [],
      failClosed: false,
    }
  }
  let baseRaw: unknown
  try {
    baseRaw = parseJSONC(baseText)
  } catch (error) {
    return {
      config: null,
      errors: [`parse error in ${basePath}: ${error instanceof Error ? error.message : String(error)}`],
      warnings: [],
      path: basePath,
      sources: [basePath],
      failClosed: false,
    }
  }
  const layers: RoutingLayer[] = [{ path: basePath, raw: baseRaw, required: true }]
  const sources = [basePath]
  let failClosed = false
  const all = routingConfigPaths(directory, { ...options, homeDir: home, globalPath })
  for (const candidate of all) {
    if (candidate === resolve(globalPath) || candidate === resolve(basePath)) continue
    if (!existsSync(candidate)) continue
    sources.push(candidate)
    try {
      const text = await readFile(candidate, "utf8")
      layers.push({ path: candidate, raw: parseJSONC(text) })
    } catch (error) {
      errors.push(`parse error in ${candidate}: ${error instanceof Error ? error.message : String(error)}`)
      failClosed = true
    }
  }
  const merged = mergeRoutingLayers(layers, options.catalog)
  const allErrors = [...errors, ...merged.errors]
  const warnings = merged.warnings
  if (!merged.config) {
    return { config: null, errors: allErrors, warnings, path: basePath, sources, failClosed: failClosed || merged.failClosed }
  }
  const config: RoutingConfig = {
    ...merged.config,
    restrictions: { ...merged.config.restrictions, failClosed: merged.config.restrictions.failClosed || failClosed },
  }
  return { config, errors: allErrors, warnings, path: basePath, sources, failClosed: failClosed || merged.failClosed }
}

/** Converts OpenCode's live `ctx.model.list()` data into catalog entries. */
export function catalogFromModelList(data: readonly unknown[]): CatalogModel[] {
  const out: CatalogModel[] = []
  for (const item of data) {
    if (!isRecord(item)) continue
    const providerID = typeof item.providerID === "string" ? item.providerID : ""
    const modelID = typeof item.id === "string" ? item.id : typeof item.modelID === "string" ? item.modelID : ""
    if (!providerID || !modelID) continue
    const variants = Array.isArray(item.variants)
      ? item.variants.map((variant) => (isRecord(variant) && typeof variant.id === "string" ? variant.id : typeof variant === "string" ? variant : "")).filter(Boolean)
      : []
    const firstCost = Array.isArray(item.cost) ? item.cost.find((entry) => isRecord(entry) && typeof entry.input === "number") : item.cost
    const cost =
      isRecord(firstCost) && typeof firstCost.input === "number"
        ? { input: firstCost.input, output: typeof firstCost.output === "number" ? firstCost.output : undefined }
        : null
    out.push({
      id: `${providerID}/${modelID}`,
      providerID,
      modelID,
      variants,
      status: typeof item.status === "string" ? item.status : undefined,
      enabled: typeof item.enabled === "boolean" ? item.enabled : undefined,
      cost,
    })
  }
  return out
}

/** Effective subscriptions for a model: modelSubscriptions overrides providerSubscriptions. */
export function subscriptionsOf(model: RoutingModel): string[] {
  return model.modelSubscriptions.length > 0 ? model.modelSubscriptions : model.providerSubscriptions
}

export type SubscriptionHealth = {
  status: "ok" | "unknown" | "unavailable" | "error"
  headroom: number | null
  reason: string
}

/** Health of one subscription from real readings only; no assumed 75% penalty. */
export function healthOfSubscription(id: string, hub: HubSnapshot): SubscriptionHealth {
  const found = hub.subscriptions.find((sub) => sub.id === id)
  if (!found) return { status: "unknown", headroom: null, reason: `subscription "${id}" is not reported by the hub; never assumed healthy` }
  if (found.status !== "ok") {
    return { status: found.status, headroom: null, reason: found.error ?? `${id} is ${found.status}; never assumed healthy` }
  }
  if (found.stale) {
    return { status: "unknown", headroom: null, reason: `${id} reading is stale after a failed refresh; never assumed healthy` }
  }
  if (!hasRequiredWindows(found)) {
    const missing = missingRequiredWindowIDs(found)
    const notReported = (found.windowApplicability?.notReported ?? []).filter((window) => missing.includes(window))
    const ambiguity = notReported.length > 0 ? `; ${notReported.join(", ")} not reported (not confirmed non-applicable) — provider applicability metadata did not establish it as omitted` : ""
    return { status: "unknown", headroom: null, reason: `${id} is missing required windows (${missing.join(", ")})${ambiguity}; never assumed healthy` }
  }
  const headroom = headroomOf(found)
  if (headroom === null) return { status: "unknown", headroom: null, reason: `${id} reported no binding coding quota; never assumed healthy` }
  return { status: "ok", headroom, reason: `${id} has ${Math.round(headroom)}% binding headroom` }
}

function groupsOf(ref: string, config: RoutingConfig): string[] {
  return Object.entries(config.groups).filter(([, refs]) => refs.includes(ref)).map(([name]) => name)
}

const EFFORT_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 }

function desiredEffort(input: RecommendationInput): string {
  const capability = (input.capability ?? "").toLowerCase()
  const agent = (input.agent ?? "").toLowerCase()
  const text = `${input.complexity ?? ""} ${input.priority ?? ""} ${capability}`.toLowerCase()
  // Complex/deep/spatial work needs high effort; otherwise simple/mechanical
  // and cheap-first implementation or delegation/coordination fit low effort.
  if (/complex|deep|spatial|hard/.test(text) && !/simple|mechanical/.test(text)) return "high"
  if (/simple|mechanical|cheap|scoped/.test(text)) return "low"
  if (agent === "orchestrator" || /implementation|delegat|coordinat|orchestrat/.test(capability)) return "low"
  return "medium"
}

function candidateOrder(input: RecommendationInput, config: RoutingConfig): string[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  const add = (ref: string) => {
    if (!(ref in config.models) || seen.has(ref)) return
    seen.add(ref)
    ordered.push(ref)
  }
  if (input.model) {
    if (input.model in config.models) add(input.model)
    else {
      // Variant-less model selection: expand to configured efforts and let
      // desiredEffort choose low/medium/high; an explicit #variant stays exact.
      const variants = Object.keys(config.models)
        .filter((ref) => ref.startsWith(`${input.model}#`) && (EFFORT_RANK[config.models[ref].effort ?? ""] !== undefined))
        .sort((left, right) => (EFFORT_RANK[config.models[left].effort ?? ""] ?? 9) - (EFFORT_RANK[config.models[right].effort ?? ""] ?? 9))
      for (const ref of variants) add(ref)
    }
  }
  if (input.group && config.groups[input.group]) for (const ref of config.groups[input.group]) add(ref)
  const agent = input.agent ? config.agents[input.agent] : undefined
  if (agent) {
    for (const ref of agent.models) add(ref)
    for (const group of agent.groups) for (const ref of config.groups[group] ?? []) add(ref)
  }
  if (!input.model && !input.group && !input.agent) for (const ref of Object.keys(config.models)) add(ref)
  return ordered
}

/**
 * Advisory recommendations ranked by ordinary agent preferences, groups,
 * capability and cost. Only real unavailability, staleness, incomplete
 * readings, hard limits and fully exhausted windows make a model ineligible.
 */
export function recommend(
  input: RecommendationInput,
  config: RoutingConfig,
  hub: HubSnapshot,
  catalog?: readonly CatalogModel[],
  now: number = Date.now(),
  policy?: RecommendationPolicy,
): Recommendation {
  const warnings: string[] = []
  const policySummary: string[] = [
    "Advisory only; manual model overrides always win",
    "Ranked by agent order, groups, capability and cost — no provider priority or fixed percentage thresholds",
    "Implementation and delegating-orchestrator tasks prefer capable lower-cost models; strong/premium models stay reserved for complex precision, 3D and review when configured",
    "Ineligible only when a model is blocked by effective policy, or a subscription is unavailable, stale, incomplete, limited or fully exhausted",
    "Ahead-of-pace warnings are advisory notices to each session, never automatic demotion",
    "ZAI MCP and monthly windows are display only; Go monthly matters",
    "Only windows the official provider positively establishes as not applicable (such as 5h on a confirmed weekly-only ChatGPT/Codex quota) are omitted from required checks; ambiguous missing windows stay incomplete and never assumed healthy",
    "Models with quota unknown (explicitly unknown, no usage adapter) are usable when allowed; their quota is never assumed healthy",
    "Peak burn comes only from configured per-model/provider schedules; an unknown schedule is not treated as off-peak. Observed usage is never re-charged; effective capacity and peak-adjusted forecasts are estimates.",
    ...(policy?.summary ?? []),
  ]
  const policyDecision = (ref: string) => (policy ? policy.model(ref) : { allowed: true })
  if (catalog === undefined) warnings.push("Live model catalog unavailable; IDs and variants were checked against config only")
  if (hub.subscriptions.every((sub) => sub.status !== "ok")) warnings.push("No subscription has a healthy quota reading; treat capacity as unavailable")

  const variantlessKnown = Object.keys(config.models).some((ref) => ref.startsWith(`${input.model}#`))
  if (input.model && !(input.model in config.models) && !variantlessKnown) warnings.push(`model "${input.model}" is not in the routing config; no recommendations`)
  if (input.group && !(input.group in config.groups)) warnings.push(`group "${input.group}" is not in the routing config; no recommendations`)
  if (input.agent && !(input.agent in config.agents)) warnings.push(`agent "${input.agent}" is not in the routing config; no recommendations`)
  if (policy) for (const warning of policy.warnings ?? []) warnings.push(warning)
  const base: Recommendation = {
    advisoryOnly: true,
    policyVersion: config.version,
    fetchedAt: hub.fetchedAt,
    ageSeconds: Math.max(0, Math.round((now - hub.fetchedAt) / 1000)),
    input,
    ordered: [],
    discouraged: [],
    alternatives: [],
    policySummary,
    warnings,
  }
  if (warnings.some((warning) => warning.includes("not in the routing config"))) return base

  const refs = candidateOrder(input, config)
  const peakWarnings = new Map<string, { advice: string; models: string[] }>()
  const addPeakAdvisory = (status: PeakStatus, ref: string) => {
    if (status.phase === "off-peak" || status.phase === "unknown") return
    const key = `${status.phase}|${status.label}|${status.advice}`
    const existing = peakWarnings.get(key)
    if (existing) {
      if (!existing.models.includes(ref)) existing.models.push(ref)
    } else {
      peakWarnings.set(key, { advice: status.advice, models: [ref] })
    }
  }
  if (input.model && policy) {
    const explicitRefs = refs.filter((ref) => ref === input.model || ref.startsWith(`${input.model}#`))
    if (explicitRefs.length > 0) {
      const blocked = explicitRefs.map((ref) => ({ ref, decision: policyDecision(ref) }))
      if (blocked.every((item) => !item.decision.allowed)) {
        const reasons = blocked.map((item) => item.decision.reason ?? "blocked by effective policy").join("; ")
        warnings.push(`model "${input.model}" is blocked by policy: ${reasons}; no fallback outside allowed providers/models`)
        return {
          ...base,
          discouraged: blocked.map((item) => ({ model: item.ref, reason: `policy: ${item.decision.reason ?? "blocked by effective policy"}` })),
          warnings,
        }
      }
    }
  }
  const catalogByRef = new Map((catalog ?? []).map((item) => [item.id, item]))
  const scored: Array<{ entry: RecommendedModel; score: number; discouraged: DiscouragedModel | null }> = []
  const discouraged: DiscouragedModel[] = []
  const complexity = (input.complexity ?? "moderate").toLowerCase()
  const priority = (input.priority ?? "balanced").toLowerCase()
  const capability = input.capability?.toLowerCase()
  const agent = input.agent ? config.agents[input.agent] : undefined

  for (const ref of refs) {
    const model = config.models[ref]
    const parsed = parseModelRef(ref)
    if (!model || !parsed) continue
    const subs = subscriptionsOf(model)
    const quotaFallback = model.quota === "unknown"
    const reasons: string[] = []
    const blocks: string[] = []
    let score = refs.indexOf(ref) * 1.5
    let headroom: number | null = null
    let quotaStatus: "known" | "unknown" = "known"
    const groupNames = groupsOf(ref, config)
    const peak = peakStatusAt(model.peak, now)
    const explicitlyRequested = !!input.model && (ref === input.model || ref.startsWith(`${input.model}#`))

    if (policy) {
      const decision = policyDecision(ref)
      if (!decision.allowed) blocks.push(`policy: ${decision.reason ?? "blocked by effective policy"}`)
    }
    if (catalog) {
      const found = catalogByRef.get(`${parsed.providerID}/${parsed.modelID}`)
      if (!found) blocks.push(`"${ref}" is not in the live model catalog`)
      else {
        if (found.enabled === false) blocks.push(`"${ref}" is disabled in the live catalog`)
        if (found.status === "deprecated") blocks.push(`"${ref}" is deprecated in the live catalog`)
        if (parsed.variant !== null && !found.variants.includes(parsed.variant)) {
          blocks.push(`variant "${parsed.variant}" is unavailable for "${parsed.providerID}/${parsed.modelID}"`)
        }
      }
    }
    if (model.discouraged) blocks.push(model.discouraged)

    if (quotaFallback && subs.length === 0) {
      reasons.push("quota unknown (no usage adapter)")
      quotaStatus = "unknown"
      headroom = null
    } else if (quotaFallback) {
      // Optional subscription (e.g. Claude statusLine): a healthy fresh reading
      // is used; partial/stale/unavailable readings fall back to explicitly
      // unknown quota; any fresh limited/exhausted window still blocks.
      let fallbackReason: string | undefined
      let healthyCount = 0
      for (const id of subs) {
        const subscriptionDecision = policy ? policy.subscription(id) : { allowed: true }
        if (!subscriptionDecision.allowed) {
          fallbackReason ??= `${id}: ${subscriptionDecision.reason ?? "not enabled"}`
          continue
        }
        const sub = hub.subscriptions.find((candidate) => candidate.id === id)
        const fresh = sub?.status === "ok" && !sub.stale
        if (fresh) {
          const label = id === "go" ? "Go" : id === "zai" ? "ZAI" : sub?.name || id
          const binding = bindingWindows(sub?.windows ?? [], id)
          const limited = binding.find((window) => window.limited)
          const exhausted = binding.find((window) => window.remainingPercent <= 0)
          if (limited) blocks.push(`${label} ${limited.label || limited.id} window is limited`)
          if (exhausted) blocks.push(`${label} ${exhausted.label || exhausted.id} window is fully exhausted`)
        }
        const health = healthOfSubscription(id, hub)
        if (health.status === "ok" && health.headroom !== null) {
          healthyCount++
          headroom = headroom === null ? health.headroom : Math.min(headroom, health.headroom)
          reasons.push(`${id} ${Math.round(health.headroom)}% left`)
        } else {
          fallbackReason ??= health.reason
        }
      }
      if (healthyCount > 0) {
        quotaStatus = "known"
      } else {
        quotaStatus = "unknown"
        headroom = null
        reasons.push(`quota unknown (fallback: ${fallbackReason ?? "subscription reading unavailable"})`)
      }
    } else {
      if (subs.length === 0) blocks.push("no subscription mapping; never assumed healthy")
      for (const id of subs) {
        const subscriptionDecision = policy ? policy.subscription(id) : { allowed: true }
        if (!subscriptionDecision.allowed) {
          blocks.push(`subscription ${id} excluded by policy: ${subscriptionDecision.reason ?? "not allowed"}`)
          continue
        }
        const health = healthOfSubscription(id, hub)
        if (health.status !== "ok" || health.headroom === null) {
          score += 100
          blocks.push(health.reason)
          continue
        }
        headroom = headroom === null ? health.headroom : Math.min(headroom, health.headroom)
        reasons.push(`${id} ${Math.round(health.headroom)}% left`)
        const sub = hub.subscriptions.find((candidate) => candidate.id === id)
        const label = id === "go" ? "Go" : id === "zai" ? "ZAI" : sub?.name || id
        const binding = bindingWindows(sub?.windows ?? [], id)
        const limited = binding.find((window) => window.limited)
        const exhausted = binding.find((window) => window.remainingPercent <= 0)
        if (limited) blocks.push(`${label} ${limited.label || limited.id} window is limited`)
        if (exhausted) blocks.push(`${label} ${exhausted.label || exhausted.id} window is fully exhausted`)
      }
    }

    if (peak.scheduled) {
      reasons.push(`peak: ${peak.label}`)
    } else {
      reasons.push("peak schedule unknown (not assumed off-peak)")
    }
    if (peak.peak && !explicitlyRequested) {
      // Prefer suitable eligible non-peak models; explicit requests keep their override.
      // Near-peak is advisory only: warn without moving an off-peak ranking.
      score += 40 + Math.max(0, (peak.multiplier ?? 1) - 1) * 5
    }
    if (capability) {
      if (model.strengths.some((strength) => strength.toLowerCase().includes(capability) || capability.includes(strength.toLowerCase()))) {
        score -= 20
        reasons.push(`strength: ${capability}`)
      }
      if (model.weaknesses.some((weakness) => weakness.toLowerCase().includes(capability) || capability.includes(weakness.toLowerCase()))) {
        score += 30
        blocks.push(`weakness: ${capability}`)
      }
    }
    // Ordinary agent preference and cost fit; no review special case.
    if (input.model && ref === input.model) score -= 50
    if (agent) {
      const agentIndex = agent.models.indexOf(ref)
      if (agentIndex !== -1) score -= Math.max(0, 15 - agentIndex * 3)
      const agentGroup = agent.groups.find((group) => config.groups[group]?.includes(ref))
      if (agentGroup) score -= 5
    }
    if (groupNames.some((group) => group === "quality" || group === "strong-thinking")) {
      if (complexity === "quality" || complexity === "complex" || priority === "quality") score -= 8
    }
    if (complexity === "simple" || complexity === "mechanical") {
      if (model.cost === "cheap") score -= 10
      if (model.cost === "premium") score += 15
    }
    // Cheap-first implementation/delegation by ordinary cost metadata: a
    // generic role/capability fit, never a provider or model-ID priority.
    const cheapFirstRole =
      !explicitlyRequested &&
      priority !== "quality" &&
      !/complex|quality/.test(complexity) &&
      ((input.agent ?? "").toLowerCase() === "orchestrator" ||
        (!!capability && /implementation|delegat|coordinat|orchestrat/.test(capability)))
    if (cheapFirstRole) {
      if (model.cost === "cheap") {
        score -= 12
        reasons.push("lower-cost model fits implementation/delegation")
      } else if (model.cost === "premium") {
        score += 12
      }
    }
    if (priority === "cheap") {
      if (model.cost === "cheap") score -= 15
      if (model.cost === "premium") score += 20
    } else if (priority === "quality") {
      if (model.cost === "cheap") score += 10
      if (model.cost === "premium") score -= 8
    }
    // Effort fit: low for simple scoped tasks, medium for ordinary
    // planning/review/3D, high for complex reasoning/deep review/spatial work.
    const want = desiredEffort(input)
    const modelEffort = model.effort ?? ""
    if (EFFORT_RANK[modelEffort] !== undefined) {
      const distance = Math.abs(EFFORT_RANK[modelEffort] - EFFORT_RANK[want])
      score += distance === 0 ? -18 : distance === 1 ? 0 : 18
      reasons.push(`effort ${modelEffort}${distance === 0 ? " (fits)" : ""}`)
    }
    if (model.notes?.toLowerCase().includes("prefer")) score -= 5

    if (blocks.length === 0 && (peak.peak || peak.nearPeak)) addPeakAdvisory(peak, ref)
    const reason = reasons.length > 0 ? reasons.join("; ") : `no binding quota evidence for ${subs.join(", ") || "unmapped subscription"}`
    if (blocks.length > 0) discouraged.push({ model: ref, reason: blocks.join("; ") })
    scored.push({
      entry: {
        model: ref,
        providerID: parsed.providerID,
        modelID: parsed.modelID,
        variant: parsed.variant,
        subscriptions: subs,
        headroom,
        cost: model.cost,
        groups: groupNames,
        reason: blocks.length > 0 ? `${reason}; discouraged: ${blocks.join("; ")}` : reason,
        alternatives: [],
        quotaStatus,
        peak,
        effectiveHeadroom: headroom === null ? null : effectiveRemainingPercent(headroom, peak),
      },
      score,
      discouraged: blocks.length > 0 ? { model: ref, reason: blocks.join("; ") } : null,
    })
  }

  for (const [key, item] of peakWarnings) {
    if (warnings.some((warning) => warning.includes(item.advice))) continue
    const label = key.split("|")[1] ?? ""
    warnings.push(`Peak advisory (${label}): ${item.models.join(", ")} — ${item.advice}`)
  }

  scored.sort((left, right) => left.score - right.score)
  const eligible = scored.filter(
    (item) => item.discouraged === null && (item.entry.quotaStatus === "unknown" || item.entry.headroom !== null),
  )
  const healthy = eligible.map((item) => item.entry.model)
  const ordered = eligible.map((item) => ({
    ...item.entry,
    alternatives: healthy.filter((ref) => ref !== item.entry.model).slice(0, 4),
  }))
  if (eligible.length === 0 && scored.length > 0) {
    const blockedByPolicy = scored.every((item) => (item.discouraged?.reason ?? "").includes("policy"))
    warnings.push(
      blockedByPolicy
        ? "Every configured candidate is blocked by effective policy; no fallback outside allowed providers/models"
        : "Every configured candidate is ineligible under the current quota readings or catalog; do not assume any is healthy",
    )
  }
  return { ...base, ordered, discouraged, alternatives: healthy.slice(0, 4), warnings }
}

/** Agent-facing text for `model_catalog`, with optional group/provider filters. */
export function modelCatalogText(
  config: RoutingConfig,
  hub: HubSnapshot,
  catalog?: readonly CatalogModel[],
  now: number = Date.now(),
  filter?: { provider?: string; group?: string },
  policy?: RecommendationPolicy,
): string {
  const groupFilter = filter?.group
  const providerFilter = filter?.provider?.toLowerCase()
  const configuredCount = Object.keys(config.models).length
  let modelRefs = Object.keys(config.models)
  if (groupFilter && config.groups[groupFilter]) modelRefs = config.groups[groupFilter].filter((ref) => ref in config.models)
  else if (groupFilter) modelRefs = []
  if (providerFilter) modelRefs = modelRefs.filter((ref) => parseModelRef(ref)?.providerID.toLowerCase() === providerFilter)
  if (policy) modelRefs = modelRefs.filter((ref) => policy.model(ref).allowed)

  const policyLine = policy?.summary && policy.summary.length > 0 ? [`Policy: ${policy.summary.join("; ")}`] : []
  const lines = [
    `Model catalog (${modelRefs.length} matching of ${configuredCount} configured, advisory):`,
    ...policyLine,
  ]
  const catalogByID = new Map((catalog ?? []).map((item) => [item.id, item]))
  for (const ref of modelRefs) {
    const model = config.models[ref]
    const parsed = parseModelRef(ref)
    const subs = subscriptionsOf(model)
    const quotaUnknown = model.quota === "unknown"
    const subscriptionHealth = subs.map((id) => {
      const state = healthOfSubscription(id, hub)
      return `${id}:${state.status}${state.headroom === null ? " (unknown, never healthy)" : ` ${Math.round(state.headroom)}% left`}`
    })
    const health = quotaUnknown
      ? subs.length === 0
        ? ["quota:unknown (no usage adapter)"]
        : [...subscriptionHealth, "fallback:quota unknown"]
      : subscriptionHealth
    const entry = catalog && parsed ? catalogByID.get(`${parsed.providerID}/${parsed.modelID}`) : undefined
    const live =
      catalog && !entry
        ? " [NOT IN LIVE CATALOG]"
        : entry?.enabled === false
          ? " [DISABLED IN CATALOG]"
          : entry?.status === "deprecated"
            ? " [DEPRECATED IN CATALOG]"
            : parsed?.variant && entry && !entry.variants.includes(parsed.variant)
              ? " [VARIANT NOT IN LIVE CATALOG]"
              : ""
    const peak = peakStatusAt(model.peak, now)
    const nextPeak = peak.nextChangeAt !== null && peak.nextChangeInMinutes !== null ? ` (next change in ${peak.nextChangeInMinutes}m)` : ""
    lines.push(
      `- ${ref}${live}: cost ${model.cost}; variants [${model.variants.join(", ") || "default"}]; subs ${health.join(", ") || "none"}; ` +
        `peak ${peak.label}${nextPeak}; ` +
        `strengths ${model.strengths.join(", ") || "none"}; weaknesses ${model.weaknesses.join(", ") || "none"}; ` +
        `effort ${model.effort ?? "unspecified"}${model.notes ? `; notes ${model.notes}` : ""}` +
        `${model.discouraged ? `; DISCOURAGED: ${model.discouraged}` : ""}`,
    )
  }

  const allowedRef = (ref: string) => !policy || policy.model(ref).allowed
  const groupEntries = groupFilter
    ? config.groups[groupFilter]
      ? [[groupFilter, config.groups[groupFilter]] as const]
      : []
    : Object.entries(config.groups)
  for (const [name, refs] of groupEntries) lines.push(`Group ${name}: ${refs.filter(allowedRef).join(", ")}`)

  const matchingSet = new Set(modelRefs)
  const groupRefsOf = (agent: { models: string[]; groups: string[] }) => new Set(agent.groups.flatMap((group) => config.groups[group] ?? []))
  for (const [name, agent] of Object.entries(config.agents)) {
    const allowedModels = agent.models.filter(allowedRef)
    const allowedGroupRefs = [...groupRefsOf(agent)].filter(allowedRef)
    const relevant = groupFilter ? agent.groups.includes(groupFilter) : providerFilter ? allowedModels.some((ref) => matchingSet.has(ref)) || allowedGroupRefs.some((ref) => matchingSet.has(ref)) : true
    if (!relevant) continue
    lines.push(`Agent ${name}: models [${allowedModels.join(", ")}] groups [${agent.groups.join(", ")}]`)
  }
  return lines.join("\n")
}

/** Agent-facing text for `model_recommendations`. */
export function recommendationText(result: Recommendation): string {
  const lines = [
    "Advisory recommendations (manual overrides always win):",
    ...result.policySummary.map((line) => `- ${line}`),
  ]
  lines.push(result.ordered.length === 0 ? "Eligible recommendations: none." : "Eligible recommendations:")
  for (const [index, item] of result.ordered.entries()) {
    lines.push(`${index + 1}. ${item.model} — ${item.reason} (alternatives: ${item.alternatives.join(", ") || "none"})`)
  }
  for (const item of result.discouraged) lines.push(`Discouraged: ${item.model} — ${item.reason}`)
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`)
  return lines.join("\n")
}