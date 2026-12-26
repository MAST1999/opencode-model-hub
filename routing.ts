import { bindingWindows, hasRequiredWindows, headroomOf, requiredWindowIDs, type HubSnapshot } from "./hub.js"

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
}

export type RoutingConfig = {
  version: number
  models: Record<string, RoutingModel>
  groups: Record<string, string[]>
  agents: Record<string, { models: string[]; groups: string[] }>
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
      if (providerSubscriptions.length === 0 && modelSubscriptions.length === 0) {
        warnings.push(`models.${ref}: no providerSubscriptions or modelSubscriptions; it will never be assumed healthy`)
      }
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

  const config: RoutingConfig = { version: 1, models, groups, agents }
  return { valid: errors.length === 0, errors, warnings, config: errors.length === 0 ? config : null }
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
    return { status: "unknown", headroom: null, reason: `${id} is missing required windows (${requiredWindowIDs(id).join(", ")}); never assumed healthy` }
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
  const text = `${input.complexity ?? ""} ${input.priority ?? ""} ${input.capability ?? ""}`.toLowerCase()
  if (/simple|mechanical|cheap|scoped/.test(text)) return "low"
  if (/complex|deep|spatial|hard/.test(text)) return "high"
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
): Recommendation {
  const warnings: string[] = []
  const policySummary: string[] = [
    "Advisory only; manual model overrides always win",
    "Ranked by agent order, groups, capability and cost — no provider priority or fixed percentage thresholds",
    "Ineligible only when a subscription is unavailable, stale, incomplete, limited or fully exhausted",
    "Ahead-of-pace warnings are advisory notices to each session, never automatic demotion",
    "ZAI MCP and monthly windows are display only; Go monthly matters",
  ]
  if (catalog === undefined) warnings.push("Live model catalog unavailable; IDs and variants were checked against config only")
  if (hub.subscriptions.every((sub) => sub.status !== "ok")) warnings.push("No subscription has a healthy quota reading; treat capacity as unavailable")

  const variantlessKnown = Object.keys(config.models).some((ref) => ref.startsWith(`${input.model}#`))
  if (input.model && !(input.model in config.models) && !variantlessKnown) warnings.push(`model "${input.model}" is not in the routing config; no recommendations`)
  if (input.group && !(input.group in config.groups)) warnings.push(`group "${input.group}" is not in the routing config; no recommendations`)
  if (input.agent && !(input.agent in config.agents)) warnings.push(`agent "${input.agent}" is not in the routing config; no recommendations`)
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
    const reasons: string[] = []
    const blocks: string[] = []
    let score = refs.indexOf(ref) * 1.5
    let headroom: number | null = null
    const groupNames = groupsOf(ref, config)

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

    if (subs.length === 0) blocks.push("no subscription mapping; never assumed healthy")
    for (const id of subs) {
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
      },
      score,
      discouraged: blocks.length > 0 ? { model: ref, reason: blocks.join("; ") } : null,
    })
  }

  scored.sort((left, right) => left.score - right.score)
  const eligible = scored.filter((item) => item.discouraged === null && item.entry.headroom !== null)
  const healthy = eligible.map((item) => item.entry.model)
  const ordered = eligible.map((item) => ({
    ...item.entry,
    alternatives: healthy.filter((ref) => ref !== item.entry.model).slice(0, 4),
  }))
  if (eligible.length === 0 && scored.length > 0) {
    warnings.push("Every configured candidate is ineligible under the current quota readings or catalog; do not assume any is healthy")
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
): string {
  const groupFilter = filter?.group
  const providerFilter = filter?.provider?.toLowerCase()
  let modelRefs = Object.keys(config.models)
  if (groupFilter && config.groups[groupFilter]) modelRefs = config.groups[groupFilter].filter((ref) => ref in config.models)
  else if (groupFilter) modelRefs = []
  if (providerFilter) modelRefs = modelRefs.filter((ref) => parseModelRef(ref)?.providerID.toLowerCase() === providerFilter)

  const lines = [`Model catalog (${modelRefs.length} matching of ${Object.keys(config.models).length} configured, advisory):`]
  const catalogByID = new Map((catalog ?? []).map((item) => [item.id, item]))
  for (const ref of modelRefs) {
    const model = config.models[ref]
    const parsed = parseModelRef(ref)
    const subs = subscriptionsOf(model)
    const health = subs.map((id) => {
      const state = healthOfSubscription(id, hub)
      return `${id}:${state.status}${state.headroom === null ? " (unknown, never healthy)" : ` ${Math.round(state.headroom)}% left`}`
    })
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
    lines.push(
      `- ${ref}${live}: cost ${model.cost}; variants [${model.variants.join(", ") || "default"}]; subs ${health.join(", ") || "none"}; ` +
        `strengths ${model.strengths.join(", ") || "none"}; weaknesses ${model.weaknesses.join(", ") || "none"}; ` +
        `effort ${model.effort ?? "unspecified"}${model.notes ? `; notes ${model.notes}` : ""}` +
        `${model.discouraged ? `; DISCOURAGED: ${model.discouraged}` : ""}`,
    )
  }

  const groupEntries = groupFilter
    ? config.groups[groupFilter]
      ? [[groupFilter, config.groups[groupFilter]] as const]
      : []
    : Object.entries(config.groups)
  for (const [name, refs] of groupEntries) lines.push(`Group ${name}: ${refs.join(", ")}`)

  const matchingSet = new Set(modelRefs)
  const groupRefsOf = (agent: { models: string[]; groups: string[] }) => new Set(agent.groups.flatMap((group) => config.groups[group] ?? []))
  for (const [name, agent] of Object.entries(config.agents)) {
    const relevant = groupFilter ? agent.groups.includes(groupFilter) : providerFilter ? agent.models.some((ref) => matchingSet.has(ref)) || [...groupRefsOf(agent)].some((ref) => matchingSet.has(ref)) : true
    if (!relevant) continue
    lines.push(`Agent ${name}: models [${agent.models.join(", ")}] groups [${agent.groups.join(", ")}]`)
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