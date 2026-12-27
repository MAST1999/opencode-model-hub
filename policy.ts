import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { parseJSONC, parseModelRef, type PolicyDecision, type RoutingRestrictions } from "./routing.js"

/**
 * Effective model policy for one working directory.
 *
 * Two independent sources narrow what may be used:
 * 1. OpenCode's own config: provider.use policies (last matching statement
 *    wins, broader files override narrower ones), legacy enabled/disabled
 *    provider lists, disabled catalog models, and the live provider/model
 *    catalog for the location.
 * 2. Folder routing rules (.opencode/model-routing.jsonc) restrictions.
 *
 * Native policies and folder restrictions are combined by intersection. A
 * folder or routing allowlist can never re-enable a provider or model that
 * OpenCode denies. Invalid folder restrictions fail closed.
 */

export type PolicyEffect = "allow" | "deny"

export type PolicyStatement = {
  action: string
  resource: string
  effect: PolicyEffect
}

export type AgentModelSetting = {
  ref: string
  variant: string | null
}

/** Only the non-secret policy metadata extracted from one config document. */
export type PolicyDocument = {
  path: string
  policies: PolicyStatement[]
  experimentalPolicies: PolicyStatement[]
  enabledProviders: string[] | undefined
  disabledProviders: string[]
  disabledModels: string[]
  agentModels: Record<string, AgentModelSetting>
  defaultModel?: AgentModelSetting
}

export type OpenCodePolicy = {
  /** provider.use statements in evaluation order: broadest (lowest authority) first. */
  statements: PolicyStatement[]
  /** Intersection of every enabled_providers list; null when none is set. */
  enabledProviders: string[] | null
  disabledProviders: string[]
  disabledModels: string[]
  agentModels: Record<string, AgentModelSetting>
  defaultModel?: AgentModelSetting
  sources: string[]
  warnings: string[]
}

export type EffectivePolicy = {
  native: OpenCodePolicy
  restrictions: RoutingRestrictions
  sources: string[]
  warnings: string[]
  summary: string[]
  provider(providerID: string): PolicyDecision
  model(ref: string): PolicyDecision
  subscription(subscriptionID: string): PolicyDecision
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
    : []
}

function statements(value: unknown): PolicyStatement[] {
  if (!Array.isArray(value)) return []
  const out: PolicyStatement[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.action !== "string" || typeof item.resource !== "string") continue
    if (item.effect !== "allow" && item.effect !== "deny") continue
    out.push({ action: item.action, resource: item.resource, effect: item.effect })
  }
  return out
}

function normalizeModelValue(value: unknown): { ref: string; variant: string | null } | undefined {
  if (typeof value === "string" && value.trim()) {
    const parsed = parseModelRef(value)
    if (!parsed) return undefined
    return { ref: `${parsed.providerID}/${parsed.modelID}`, variant: parsed.variant }
  }
  if (isRecord(value) && typeof value.providerID === "string") {
    const modelID = typeof value.model === "string" ? value.model : typeof value.id === "string" ? value.id : undefined
    if (!modelID) return undefined
    const variant = typeof value.variant === "string" && value.variant.trim() ? value.variant.trim() : null
    return { ref: `${value.providerID.trim()}/${modelID.trim()}`, variant }
  }
  return undefined
}

/** Safe wildcard matcher used by OpenCode policy resources: full-value * and ?. */
export function matchesPolicyPattern(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^$(){}|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  try {
    return new RegExp(`^${escaped}$`).test(value)
  } catch {
    return pattern === value
  }
}

export function emptyPolicyDocument(path = ""): PolicyDocument {
  return {
    path,
    policies: [],
    experimentalPolicies: [],
    enabledProviders: undefined,
    disabledProviders: [],
    disabledModels: [],
    agentModels: {},
  }
}

/**
 * Extracts only policy-related metadata from a config info object. Provider
 * settings, headers, credentials, instructions and prompts never leave this
 * function.
 */
export function extractPolicyDocument(path: string, info: unknown): PolicyDocument {
  const doc = emptyPolicyDocument(path)
  if (!isRecord(info)) return doc
  doc.policies = statements(info.policies)
  if (isRecord(info.experimental)) doc.experimentalPolicies = statements(info.experimental.policies)
  if (Array.isArray(info.enabled_providers)) doc.enabledProviders = stringArray(info.enabled_providers)
  if (Array.isArray(info.disabled_providers)) doc.disabledProviders = stringArray(info.disabled_providers)

  if (isRecord(info.providers)) {
    for (const [providerID, provider] of Object.entries(info.providers)) {
      if (!isRecord(provider) || !isRecord(provider.models)) continue
      for (const [modelID, model] of Object.entries(provider.models)) {
        if (!isRecord(model)) continue
        // Conservative: any explicit disable in a layer stays disabled.
        if (model.disabled === true) doc.disabledModels.push(`${providerID}/${modelID}`)
      }
    }
  }

  if (isRecord(info.agents)) {
    for (const [agentID, agent] of Object.entries(info.agents)) {
      if (!isRecord(agent)) continue
      const model = normalizeModelValue(agent.model)
      if (model) doc.agentModels[agentID] = model
    }
  }
  const defaultModel = normalizeModelValue(info.model)
  if (defaultModel) doc.defaultModel = defaultModel
  return doc
}

/** Converts /api/config entries into minimal policy documents in returned order. */
export function documentsFromConfigEntries(entries: unknown): PolicyDocument[] {
  if (!Array.isArray(entries)) return []
  const docs: PolicyDocument[] = []
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "document" || !isRecord(entry.info)) continue
    const path = typeof entry.path === "string" ? entry.path : ""
    docs.push(extractPolicyDocument(path, entry.info))
  }
  return docs
}

/** Converts /api/agent data into effective agent model preferences. */
export function agentModelsFromApi(data: unknown): Record<string, AgentModelSetting> {
  const out: Record<string, AgentModelSetting> = {}
  const items = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.data) ? data.data : []
  for (const item of items) {
    if (!isRecord(item)) continue
    const id = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : undefined
    if (!id) continue
    const model = normalizeModelValue(item.model)
    if (model) out[id] = model
  }
  return out
}

export type PolicyOrderOptions = {
  homeDir?: string
  xdgConfigHome?: string
  globalDir?: string
  systemDir?: string
}

export function globalConfigDirectory(options: PolicyOrderOptions = {}): string {
  if (options.globalDir) return resolve(options.globalDir)
  const xdg = options.xdgConfigHome ?? process.env.XDG_CONFIG_HOME
  if (xdg && xdg.trim()) return resolve(xdg, "opencode")
  return resolve(options.homeDir ?? homedir(), ".config", "opencode")
}

export function systemConfigDirectory(options: PolicyOrderOptions = {}): string {
  return resolve(options.systemDir ?? "/etc/opencode")
}

export function configFileIn(dir: string, name = "opencode"): string[] {
  // Both spellings are accepted by OpenCode; when both exist list JSON then JSONC.
  return [join(dir, `${name}.json`), join(dir, `${name}.jsonc`)].filter((path) => existsSync(path))
}

/**
 * Candidate OpenCode config files for a working directory, whether or not they
 * exist, in settings merge order (lowest to highest):
 * global, direct project files outer -> inner, .opencode files outer -> inner,
 * then the system directory.
 */
export function openCodeConfigCandidates(directory: string, options: PolicyOrderOptions = {}): string[] {
  const root = resolve(directory)
  const globalDir = globalConfigDirectory(options)
  const systemDir = systemConfigDirectory(options)
  const out: string[] = [join(globalDir, "opencode.json"), join(globalDir, "opencode.jsonc")]
  const ancestors: string[] = []
  let current = root
  for (;;) {
    ancestors.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const dir of ancestors) {
    if (dir === globalDir) continue
    out.push(join(dir, "opencode.json"), join(dir, "opencode.jsonc"))
  }
  for (const dir of ancestors) {
    if (dir === globalDir) continue
    out.push(join(dir, ".opencode", "opencode.json"), join(dir, ".opencode", "opencode.jsonc"))
  }
  out.push(join(systemDir, "opencode.json"), join(systemDir, "opencode.jsonc"))
  return Array.from(new Set(out))
}

export function discoverOpenCodeConfigFiles(directory: string, options: PolicyOrderOptions = {}): string[] {
  return openCodeConfigCandidates(directory, options).filter((path) => existsSync(path))
}

function pathCategory(path: string, options: PolicyOrderOptions): "other" | "dot" | "direct" | "global" | "system" {
  if (!path) return "other"
  const abs = resolve(path)
  const globalDir = globalConfigDirectory(options)
  const systemDir = systemConfigDirectory(options)
  if (abs === globalDir || abs.startsWith(globalDir + sep)) return "global"
  if (abs === systemDir || abs.startsWith(systemDir + sep)) return "system"
  if (basename(dirname(abs)) === ".opencode") return "dot"
  return "direct"
}

/**
 * Orders documents for provider policy evaluation, lowest authority first.
 * OpenCode evaluates policies from broader configuration later, so within a
 * file the last match wins and a project allow cannot lift a global deny.
 * Settings order: global, direct outer->inner, .opencode outer->inner, system.
 * Policy order: .opencode inner->outer, direct inner->outer, global, system.
 */
export function orderDocumentsForPolicy(docs: readonly PolicyDocument[], options: PolicyOrderOptions = {}): PolicyDocument[] {
  const buckets: Record<ReturnType<typeof pathCategory>, PolicyDocument[]> = {
    other: [], dot: [], direct: [], global: [], system: [],
  }
  for (const doc of docs) buckets[pathCategory(doc.path, options)].push(doc)
  // Input order for project docs is outer->inner; reverse so inner (narrower)
  // is evaluated first and outer (broader) last.
  return [
    ...buckets.other,
    ...[...buckets.dot].reverse(),
    ...[...buckets.direct].reverse(),
    ...buckets.global,
    ...buckets.system,
  ]
}

function intersectLists(current: string[] | null, next: string[]): string[] {
  if (current === null) return next
  return current.filter((item) => next.includes(item))
}

function unionLists(current: string[], next: readonly string[]): string[] {
  const out = [...current]
  for (const item of next) if (!out.includes(item)) out.push(item)
  return out
}

export function buildOpenCodePolicy(
  docs: readonly PolicyDocument[],
  options: PolicyOrderOptions & { agentModels?: Record<string, AgentModelSetting> } = {},
): OpenCodePolicy {
  const warnings: string[] = []
  let enabledProviders: string[] | null = null
  const disabledProviders: string[] = []
  const disabledModels: string[] = []
  const agentModels: Record<string, AgentModelSetting> = {}
  let defaultModel: AgentModelSetting | undefined

  // Ordinary settings are merged from lower to higher settings priority.
  for (const doc of docs) {
    if (doc.enabledProviders !== undefined) enabledProviders = intersectLists(enabledProviders, doc.enabledProviders)
    for (const providerID of doc.disabledProviders) if (!disabledProviders.includes(providerID)) disabledProviders.push(providerID)
    for (const ref of doc.disabledModels) if (!disabledModels.includes(ref)) disabledModels.push(ref)
    for (const [agentID, model] of Object.entries(doc.agentModels)) agentModels[agentID] = model
    if (doc.defaultModel) defaultModel = doc.defaultModel
  }
  if (options.agentModels) for (const [agentID, model] of Object.entries(options.agentModels)) agentModels[agentID] = model

  // Policies are evaluated from lowest to highest authority; within a file,
  // statements keep their written order (older experimental.policies first,
  // then policies), so the last matching provider.use wins.
  const ordered = orderDocumentsForPolicy(docs, options)
  const statements: PolicyStatement[] = []
  for (const doc of ordered) {
    for (const statement of [...doc.experimentalPolicies, ...doc.policies]) {
      if (statement.action === "provider.use") statements.push(statement)
    }
  }
  if (ordered.some((doc) => doc.experimentalPolicies.length > 0) && ordered.every((doc) => doc.policies.length === 0)) {
    warnings.push("Policies came from experimental.policies; move them to policies")
  }
  const sources = docs.map((doc) => doc.path).filter(Boolean)
  return { statements, enabledProviders, disabledProviders, disabledModels, agentModels, defaultModel, sources, warnings }
}

/** Loads only policy metadata from OpenCode config files without touching secrets. */
export async function loadOpenCodePolicyFromFiles(
  directory: string,
  options: PolicyOrderOptions & { files?: string[] } = {},
): Promise<{ policy: OpenCodePolicy; files: string[]; errors: string[] }> {
  const files = options.files ?? discoverOpenCodeConfigFiles(directory, options)
  const docs: PolicyDocument[] = []
  const errors: string[] = []
  for (const path of files) {
    try {
      const text = await readFile(path, "utf8")
      docs.push(extractPolicyDocument(path, parseJSONC(text)))
    } catch (error) {
      errors.push(`OpenCode config ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { policy: buildOpenCodePolicy(docs, options), files, errors }
}

const SUBSCRIPTION_PROVIDERS: Record<string, string[]> = {
  zai: ["zai-coding-plan"],
  go: ["opencode-go"],
  gpt: ["openai"],
  gemini: ["gemini", "google"],
  claude: ["claude-agent"],
}

function deny(reason: string): PolicyDecision {
  return { allowed: false, reason }
}

function allow(): PolicyDecision {
  return { allowed: true }
}

function listText(items: readonly string[]): string {
  return items.length > 0 ? items.join(", ") : "none"
}

export function decideProvider(policy: OpenCodePolicy, restrictions: RoutingRestrictions, providerID: string): PolicyDecision {
  if (restrictions.failClosed) return deny("invalid folder routing restrictions; failing closed")
  if (restrictions.denyProviders.includes(providerID)) return deny(`provider "${providerID}" is denied by folder routing restrictions`)
  if (restrictions.allowProviders !== null && !restrictions.allowProviders.includes(providerID)) {
    return deny(`provider "${providerID}" is not in folder allowed providers [${listText(restrictions.allowProviders)}]`)
  }
  if (policy.disabledProviders.includes(providerID)) return deny(`provider "${providerID}" is disabled by OpenCode config`)
  if (policy.enabledProviders !== null && !policy.enabledProviders.includes(providerID)) {
    return deny(`provider "${providerID}" is not in OpenCode enabled_providers [${listText(policy.enabledProviders)}]`)
  }
  let decision: PolicyEffect | undefined
  let matched: string | undefined
  for (const statement of policy.statements) {
    if (statement.action !== "provider.use" || !matchesPolicyPattern(statement.resource, providerID)) continue
    decision = statement.effect
    matched = statement.resource
  }
  if (decision === "deny") return deny(`provider "${providerID}" is denied by OpenCode provider.use policy "${matched}"`)
  return allow()
}

export function decideModel(policy: OpenCodePolicy, restrictions: RoutingRestrictions, ref: string): PolicyDecision {
  const parsed = parseModelRef(ref)
  if (!parsed) return deny(`invalid model reference "${ref}"`)
  const providerDecision = decideProvider(policy, restrictions, parsed.providerID)
  if (!providerDecision.allowed) return providerDecision
  const base = `${parsed.providerID}/${parsed.modelID}`
  if (policy.disabledModels.includes(base) || policy.disabledModels.includes(ref)) {
    return deny(`model "${base}" is disabled by OpenCode config`)
  }
  if (restrictions.allowModels !== null && !restrictions.allowModels.includes(base)) {
    return deny(`model "${base}" is not in folder allowed models [${listText(restrictions.allowModels)}]`)
  }
  for (const denied of restrictions.denyModels) {
    const deniedParsed = parseModelRef(denied)
    if (!deniedParsed) continue
    const deniedBase = `${deniedParsed.providerID}/${deniedParsed.modelID}`
    if (deniedBase !== base) continue
    if (deniedParsed.variant === null || deniedParsed.variant === parsed.variant) {
      return deny(`model "${ref}" is denied by folder routing restrictions`)
    }
  }
  return allow()
}

export function decideSubscription(
  policy: OpenCodePolicy,
  restrictions: RoutingRestrictions,
  subscriptionID: string,
  options: { claudeUsage?: boolean } = {},
): PolicyDecision {
  if (restrictions.failClosed) return deny("invalid folder routing restrictions; failing closed")
  if (subscriptionID === "claude" && options.claudeUsage !== true) {
    return deny('Claude usage is not enabled for this folder (set "claudeUsage": true in .opencode/model-routing.jsonc)')
  }
  const providers = SUBSCRIPTION_PROVIDERS[subscriptionID]
  if (!providers) return allow()
  const decisions = providers.map((providerID) => decideProvider(policy, restrictions, providerID))
  if (decisions.some((decision) => decision.allowed)) return allow()
  return deny(`subscription "${subscriptionID}" is excluded: ${decisions.map((decision) => decision.reason).filter(Boolean).join("; ")}`)
}

function restrictionSummary(restrictions: RoutingRestrictions): string[] {
  const lines: string[] = []
  if (restrictions.failClosed) lines.push("Folder routing restrictions are invalid: failing closed (no provider or model allowed)")
  if (restrictions.allowProviders !== null) lines.push(`Folder routing allowlist: providers [${listText(restrictions.allowProviders)}]`)
  if (restrictions.denyProviders.length > 0) lines.push(`Folder routing denied providers: [${listText(restrictions.denyProviders)}]`)
  if (restrictions.allowModels !== null) lines.push(`Folder routing allowlist: models [${listText(restrictions.allowModels)}]`)
  if (restrictions.denyModels.length > 0) lines.push(`Folder routing denied models: [${listText(restrictions.denyModels)}]`)
  return lines
}

export function createEffectivePolicy(
  native: OpenCodePolicy,
  restrictions: RoutingRestrictions,
  options: { claudeUsage?: boolean } = {},
): EffectivePolicy {
  const summary: string[] = []
  summary.push(...restrictionSummary(restrictions))
  if (options.claudeUsage === true) summary.push('Claude usage opt-in: enabled for this folder tree (statusLine bridge state)')
  if (native.statements.length > 0) {
    summary.push(
      `OpenCode provider.use policies: ${native.statements.map((s) => `${s.effect} ${s.resource}`).join(", ")}`,
    )
  }
  if (native.enabledProviders !== null) summary.push(`OpenCode enabled_providers: [${listText(native.enabledProviders)}]`)
  if (native.disabledProviders.length > 0) summary.push(`OpenCode disabled_providers: [${listText(native.disabledProviders)}]`)
  if (native.disabledModels.length > 0) {
    const shown = native.disabledModels.slice(0, 5).join(", ")
    const more = native.disabledModels.length > 5 ? `, +${native.disabledModels.length - 5} more` : ""
    summary.push(`OpenCode disabled models: [${shown}${more}]`)
  }
  const sources = native.sources
  return {
    native,
    restrictions,
    sources,
    warnings: native.warnings,
    summary,
    provider: (providerID) => decideProvider(native, restrictions, providerID),
    model: (ref) => decideModel(native, restrictions, ref),
    subscription: (subscriptionID) => decideSubscription(native, restrictions, subscriptionID, options),
  }
}
