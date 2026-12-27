import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import plugin from "../index.js"
import { decorateSubscription, unavailableSubscription, type HubSnapshot } from "../hub.js"
import type { UsageWindow } from "../rpc.js"
import {
  loadRoutingConfigForDirectory,
  mergeRestrictions,
  mergeRoutingLayers,
  modelCatalogText,
  parseRestrictions,
  recommend,
  recommendationText,
  validateRoutingConfig,
  type CatalogModel,
  type RoutingConfig,
} from "../routing.js"
import {
  buildOpenCodePolicy,
  createEffectivePolicy,
  decideModel,
  decideProvider,
  decideSubscription,
  documentsFromConfigEntries,
  extractPolicyDocument,
  loadOpenCodePolicyFromFiles,
  matchesPolicyPattern,
  orderDocumentsForPolicy,
} from "../policy.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET_5H = NOW + 3 * 3_600_000
const RESET_WEEKLY = NOW + 4 * 86_400_000
const catalog: CatalogModel[] = [
  { id: "openai/gpt-6.3-astra", providerID: "openai", modelID: "gpt-6.3-astra", variants: ["low", "medium", "high"] },
  { id: "zai-coding-plan/glm-5.4", providerID: "zai-coding-plan", modelID: "glm-5.4", variants: ["low", "high", "max"] },
  { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", variants: ["none", "high"] },
  { id: "claude-agent/opus", providerID: "claude-agent", modelID: "opus", variants: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-agent/haiku", providerID: "claude-agent", modelID: "haiku", variants: ["low", "medium", "high", "xhigh", "max"] },
]
const tempRoots: string[] = []

async function tempDir(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `zai-policy-${label}-`))
  tempRoots.push(root)
  return root
}

afterAll(async () => {
  for (const root of tempRoots) await rm(root, { recursive: true, force: true })
})

function window(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "5h", label: "5h", kind: "coding", usedPercent: 10, remainingPercent: 90,
    resetAt: RESET_5H, used: null, quota: null, remaining: null, ...overrides,
  }
}

function snapshot(): HubSnapshot {
  const mk = (id: string, name: string) =>
    decorateSubscription(
      {
        id, name, status: "ok", level: "", source: "test", stale: false, integration: "test", fetchedAt: NOW,
        windows: [window(), window({ id: "weekly", label: "Weekly", remainingPercent: 80, resetAt: RESET_WEEKLY })],
      },
      [],
      NOW,
    )
  return {
    ok: true,
    subscriptions: [mk("zai", "Z.AI"), mk("go", "Go"), mk("gpt", "GPT"), unavailableSubscription("gemini", "Gemini", "x", "test", 0)],
    fetchedAt: NOW,
  }
}

const baseRouting = {
  version: 1,
  models: {
    "openai/gpt-6.3-astra#medium": { providerSubscriptions: ["gpt"], cost: "premium", strengths: ["review"], variants: ["low", "medium", "high"] },
    "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"], cost: "moderate", strengths: ["quality"], variants: ["low", "high", "max"] },
  },
  groups: { quality: ["zai-coding-plan/glm-5.4#high", "openai/gpt-6.3-astra#medium"] },
  agents: { review: { models: ["zai-coding-plan/glm-5.4#high", "openai/gpt-6.3-astra#medium"], groups: ["quality"] } },
}

const claudeModel = {
  quota: "unknown",
  cost: "premium",
  variants: ["low", "medium", "high", "xhigh", "max"],
  strengths: ["review", "quality"],
  effort: "medium",
}

function policyFor(nativeDocs: unknown[], restrictions: Parameters<typeof createEffectivePolicy>[1]) {
  const policy = buildOpenCodePolicy(documentsFromConfigEntries(nativeDocs), { globalDir: "/home/u/.config/opencode", systemDir: "/etc/opencode" })
  return createEffectivePolicy(policy, restrictions)
}

describe("folder restrictions parsing and merge", () => {
  test("shipped folder-local example validates against its catalog", async () => {
    const { readFile } = await import("node:fs/promises")
    const { parseJSONC } = await import("../routing.js")
    const raw = parseJSONC(await readFile(new URL("../model-routing.local.example.jsonc", import.meta.url), "utf8"))
    const checked = validateRoutingConfig(raw, catalog)
    expect(checked.errors).toEqual([])
    expect(checked.warnings).toEqual([])
    expect(checked.config!.restrictions.allowProviders).toEqual(["claude-agent"])
    expect(checked.config!.models["claude-agent/opus#medium"].quota).toBe("unknown")
  })

  test("validates restriction shapes and fails closed on malformed blocks", () => {
    const valid = parseRestrictions({ allowProviders: ["claude-agent"], denyModels: ["claude-agent/opus#high"] })
    expect(valid.valid).toBe(true)
    expect(valid.restrictions.allowProviders).toEqual(["claude-agent"])
    expect(valid.restrictions.denyModels).toEqual(["claude-agent/opus#high"])

    for (const bad of [
      { allowProviders: "claude-agent" },
      { allowProviders: ["bad/provider"] },
      { unknown: [] },
      { allowModels: ["openai/gpt-6.3-astra#high"] },
      { allowModels: ["not-a-ref"] },
    ]) {
      const parsed = parseRestrictions(bad)
      expect(parsed.valid).toBe(false)
      expect(parsed.errors.length).toBeGreaterThan(0)
    }
  })

  test("restrictions stack monotonically: allowlists intersect, denylists union, empty allows nothing", () => {
    const a = parseRestrictions({ allowProviders: ["claude-agent", "openai"], denyProviders: ["zai-coding-plan"] }).restrictions
    const b = parseRestrictions({ allowProviders: ["claude-agent"], denyProviders: ["opencode-go"], denyModels: ["claude-agent/opus#high"] }).restrictions
    const merged = mergeRestrictions(a, b)
    expect(merged.allowProviders).toEqual(["claude-agent"])
    expect(merged.denyProviders).toEqual(["zai-coding-plan", "opencode-go"])
    expect(merged.denyModels).toEqual(["claude-agent/opus#high"])

    const none = parseRestrictions({ allowProviders: [] }).restrictions
    const empty = mergeRestrictions(a, none)
    expect(empty.allowProviders).toEqual([])

    const invalid = mergeRoutingLayers([
      { path: "global.jsonc", raw: baseRouting, required: true },
      { path: "local.jsonc", raw: { version: 1, restrictions: { allowProviders: "claude-agent" } } },
    ])
    expect(invalid.valid).toBe(true)
    expect(invalid.config?.restrictions.failClosed).toBe(true)
    expect(invalid.errors.join(" ")).toContain("allowProviders")
  })
})

describe("folder .opencode/model-routing.jsonc layers and isolation", () => {
  test("ancestor inheritance, local overrides, nested restrictions, sibling isolation and live edits", async () => {
    const root = await tempDir("layers")
    const home = join(root, "home")
    const globalPath = join(home, ".config", "opencode", "model-routing.jsonc")
    await mkdir(join(home, ".config", "opencode"), { recursive: true })
    await writeFile(globalPath, JSON.stringify(baseRouting))

    const repoA = join(root, "repoA")
    const nested = join(repoA, "packages", "sub")
    const repoB = join(root, "repoB")
    await mkdir(join(repoA, ".opencode"), { recursive: true })
    await writeFile(
      join(repoA, ".opencode", "model-routing.jsonc"),
      JSON.stringify({
        version: 1,
        restrictions: { allowProviders: ["claude-agent", "openai"] },
        models: { "claude-agent/opus#medium": claudeModel },
        agents: { review: { models: ["claude-agent/opus#medium", "openai/gpt-6.3-astra#medium"] } },
      }),
    )
    await mkdir(join(nested, ".opencode"), { recursive: true })
    await writeFile(
      join(nested, ".opencode", "model-routing.jsonc"),
      JSON.stringify({
        version: 1,
        restrictions: { allowProviders: ["claude-agent"] },
        agents: { review: { models: ["claude-agent/opus#medium"], groups: [] } },
      }),
    )
    await mkdir(join(repoB, ".opencode"), { recursive: true })
    await writeFile(
      join(repoB, ".opencode", "model-routing.jsonc"),
      JSON.stringify({
        version: 1,
        restrictions: { allowProviders: ["openai"] },
        agents: { review: { models: ["openai/gpt-6.3-astra#medium"], groups: [] } },
      }),
    )

    const loadedNested = await loadRoutingConfigForDirectory(nested, { globalPath, examplePath: join(root, "missing-example.jsonc"), catalog })
    expect(loadedNested.config).not.toBeNull()
    expect(loadedNested.sources).toContain(join(repoA, ".opencode", "model-routing.jsonc"))
    expect(loadedNested.sources).toContain(join(nested, ".opencode", "model-routing.jsonc"))
    expect(loadedNested.config!.restrictions.allowProviders).toEqual(["claude-agent"])
    expect(loadedNested.config!.agents.review).toEqual({ models: ["claude-agent/opus#medium"], groups: [] })
    expect(loadedNested.config!.models["claude-agent/opus#medium"].quota).toBe("unknown")
    // Global models are preserved alongside local ones.
    expect(loadedNested.config!.models["zai-coding-plan/glm-5.4#high"]).toBeDefined()

    const loadedSibling = await loadRoutingConfigForDirectory(repoB, { globalPath, examplePath: join(root, "missing.jsonc"), catalog })
    expect(loadedSibling.config!.restrictions.allowProviders).toEqual(["openai"])
    expect(loadedSibling.config!.agents.review).toEqual({ models: ["openai/gpt-6.3-astra#medium"], groups: [] })
    expect(loadedSibling.config!.models["claude-agent/opus#medium"]).toBeUndefined()
    expect(loadedSibling.sources).not.toContain(join(repoA, ".opencode", "model-routing.jsonc"))

    // Re-reading repoA after repoB shows no cross-session bleed.
    const again = await loadRoutingConfigForDirectory(repoA, { globalPath, examplePath: join(root, "missing.jsonc"), catalog })
    expect(again.config!.restrictions.allowProviders).toEqual(["claude-agent", "openai"])
    expect(again.config!.agents.review.models).toEqual(["claude-agent/opus#medium", "openai/gpt-6.3-astra#medium"])

    // Config edits are picked up on the next load: invalid restrictions fail closed.
    await writeFile(join(nested, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, restrictions: { allowProviders: ["claude-agent"], allowModels: "claude-agent/opus" } }))
    const broken = await loadRoutingConfigForDirectory(nested, { globalPath, examplePath: join(root, "missing.jsonc"), catalog })
    expect(broken.config).not.toBeNull()
    expect(broken.config!.restrictions.failClosed).toBe(true)
    expect(broken.errors.join(" ")).toContain("allowModels")
    const policy = createEffectivePolicy(buildOpenCodePolicy([]), broken.config!.restrictions)
    expect(policy.provider("claude-agent")).toMatchObject({ allowed: false })
    expect(policy.subscription("zai").allowed).toBe(false)
    const rec = recommend({ agent: "review" }, broken.config!, snapshot(), catalog, NOW, policy)
    expect(rec.ordered).toEqual([])
    expect(rec.warnings.join(" ")).toContain("blocked by effective policy")

    // Fixing the file restores the local allowlist.
    await writeFile(join(nested, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, restrictions: { allowProviders: ["claude-agent"] } }))
    const fixed = await loadRoutingConfigForDirectory(nested, { globalPath, examplePath: join(root, "missing.jsonc"), catalog })
    expect(fixed.config!.restrictions.failClosed).toBe(false)
    expect(fixed.config!.restrictions.allowProviders).toEqual(["claude-agent"])
  })
})

describe("OpenCode config policies and conflict handling", () => {
  test("extracts only non-secret policy metadata", () => {
    const doc = extractPolicyDocument("/x/opencode.jsonc", {
      policies: [{ action: "provider.use", resource: "*", effect: "deny" }],
      providers: {
        vendor: {
          settings: { apiKey: "SECRET-KEY", baseURL: "https://secret.example" },
          models: { "m1": { disabled: true }, "m2": { settings: {} } },
        },
      },
      agents: { review: { model: "vendor/m1#high", prompt: "SECRET-PROMPT", permissions: [{ action: "read", resource: "*", effect: "allow" }] } },
      mcp: { servers: { x: { headers: { Authorization: "SECRET-TOKEN" } } } },
    })
    const serialized = JSON.stringify(doc)
    expect(serialized).not.toContain("SECRET")
    expect(doc.policies).toEqual([{ action: "provider.use", resource: "*", effect: "deny" }])
    expect(doc.disabledModels).toEqual(["vendor/m1"])
    expect(doc.agentModels.review).toEqual({ ref: "vendor/m1", variant: "high" })
  })

  test("policy authority: within file last match wins; broader files override narrower", () => {
    const global = extractPolicyDocument("/home/u/.config/opencode/opencode.jsonc", {
      policies: [{ action: "provider.use", resource: "openai", effect: "deny" }],
    })
    const directOuter = extractPolicyDocument("/work/opencode.jsonc", { policies: [{ action: "provider.use", resource: "openai", effect: "allow" }] })
    const directInner = extractPolicyDocument("/work/pkg/opencode.jsonc", { policies: [{ action: "provider.use", resource: "openai", effect: "deny" }] })
    const dotInner = extractPolicyDocument("/work/pkg/.opencode/opencode.jsonc", { policies: [{ action: "provider.use", resource: "openai", effect: "allow" }] })
    const opts = { globalDir: "/home/u/.config/opencode", systemDir: "/etc/opencode" }
    // Settings order: global, direct outer, direct inner, dot inner.
    const ordered = orderDocumentsForPolicy([global, directOuter, directInner, dotInner], opts).map((d) => d.path)
    expect(ordered).toEqual([
      "/work/pkg/.opencode/opencode.jsonc",
      "/work/pkg/opencode.jsonc",
      "/work/opencode.jsonc",
      "/home/u/.config/opencode/opencode.jsonc",
    ])
    const policy = buildOpenCodePolicy([global, directOuter, directInner, dotInner], opts)
    // Global deny is evaluated last and cannot be lifted by a project allow.
    expect(decideProvider(policy, parseRestrictions(undefined).restrictions, "openai").allowed).toBe(false)

    // Direct outer deny beats direct inner allow.
    const outerDeny = extractPolicyDocument("/work/opencode.jsonc", { policies: [{ action: "provider.use", resource: "x", effect: "deny" }] })
    const innerAllow = extractPolicyDocument("/work/pkg/opencode.jsonc", { policies: [{ action: "provider.use", resource: "x", effect: "allow" }] })
    const conflict = buildOpenCodePolicy([outerDeny, innerAllow], opts)
    expect(decideProvider(conflict, parseRestrictions(undefined).restrictions, "x").allowed).toBe(false)

    // Within one file, a later exception lifts an earlier broad deny.
    const allowDeny = extractPolicyDocument("", {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "claude-agent", effect: "allow" },
      ],
    })
    const p = buildOpenCodePolicy([allowDeny], opts)
    expect(decideProvider(p, parseRestrictions(undefined).restrictions, "claude-agent").allowed).toBe(true)
    expect(decideProvider(p, parseRestrictions(undefined).restrictions, "openai").allowed).toBe(false)
    expect(decideProvider(p, parseRestrictions({ allowProviders: ["openai"] }).restrictions, "openai").allowed).toBe(false)
    expect(decideProvider(p, parseRestrictions({ allowProviders: ["claude-agent"] }).restrictions, "openai").allowed).toBe(false)
    expect(matchesPolicyPattern("company-*", "company-us")).toBe(true)
    expect(matchesPolicyPattern("company-*", "my-company-us")).toBe(false)
  })

  test("restrictive allowlists never broaden native policies; disabled models and legacy lists are hard gates", () => {
    const native = buildOpenCodePolicy(
      [
        extractPolicyDocument("", {
          policies: [
            { action: "provider.use", resource: "zai-coding-plan", effect: "deny" },
            { action: "provider.use", resource: "opencode-go", effect: "deny" },
            { action: "provider.use", resource: "opencode", effect: "deny" },
          ],
          providers: { openai: { models: { "gpt-6.3-astra": { disabled: true } } } },
        }),
      ],
      { globalDir: "/home/u/.config/opencode", systemDir: "/etc/opencode" },
    )
    const restrictions = parseRestrictions({ allowProviders: ["zai-coding-plan", "openai", "claude-agent"] }).restrictions
    const policy = createEffectivePolicy(native, restrictions)
    // Routing allowlist cannot re-enable natively denied zai.
    expect(policy.provider("zai-coding-plan").allowed).toBe(false)
    expect(policy.provider("zai-coding-plan").reason).toContain("provider.use")
    expect(policy.provider("opencode-go").allowed).toBe(false)
    expect(policy.provider("openai").allowed).toBe(true)
    expect(policy.provider("claude-agent").allowed).toBe(true)
    expect(policy.provider("some-other").allowed).toBe(false)
    expect(policy.model("openai/gpt-6.3-astra#high").allowed).toBe(false)
    expect(policy.model("openai/gpt-6.3-astra#high").reason).toContain("disabled")
    expect(policy.subscription("zai").allowed).toBe(false)
    expect(policy.subscription("go").allowed).toBe(false)
    expect(policy.subscription("gpt").allowed).toBe(true)

    // Legacy provider lists still gate providers.
    const legacy = buildOpenCodePolicy(
      [extractPolicyDocument("", { enabled_providers: ["openai", "claude-agent"], disabled_providers: ["openai"] })],
      { globalDir: "/home/u/.config/opencode", systemDir: "/etc/opencode" },
    )
    const legacyPolicy = createEffectivePolicy(legacy, parseRestrictions(undefined).restrictions)
    expect(legacyPolicy.provider("openai").allowed).toBe(false)
    expect(legacyPolicy.provider("claude-agent").allowed).toBe(true)
    expect(legacyPolicy.provider("opencode-go").allowed).toBe(false)

    // Variant-specific denyModels and allowModels intersections.
    const r = parseRestrictions({ allowModels: ["claude-agent/opus"], denyModels: ["claude-agent/opus#high"] }).restrictions
    expect(decideModel(native, r, "claude-agent/opus#medium").allowed).toBe(true)
    expect(decideModel(native, r, "claude-agent/opus#high").allowed).toBe(false)
    expect(decideModel(native, r, "openai/gpt-6.3-astra#medium").allowed).toBe(false)
    expect(decideSubscription(native, r, "zai").allowed).toBe(false)
  })

  test("reads policy metadata from nested OpenCode config files and sees edits", async () => {
    const root = await tempDir("opencode-config")
    const home = join(root, "home")
    const nested = join(root, "repo", "pkg")
    const globalDir = join(home, ".config", "opencode")
    await mkdir(globalDir, { recursive: true })
    await mkdir(nested, { recursive: true })
    await writeFile(join(globalDir, "opencode.jsonc"), JSON.stringify({ policies: [{ action: "provider.use", resource: "openai", effect: "deny" }] }))
    await writeFile(join(root, "repo", "opencode.jsonc"), JSON.stringify({ policies: [{ action: "provider.use", resource: "openai", effect: "allow" }] }))
    const opts = { homeDir: home, xdgConfigHome: "", systemDir: join(root, "no-system") }
    const loaded = await loadOpenCodePolicyFromFiles(nested, opts)
    expect(loaded.files).toContain(join(globalDir, "opencode.jsonc"))
    expect(loaded.files).toContain(join(root, "repo", "opencode.jsonc"))
    expect(decideProvider(loaded.policy, parseRestrictions(undefined).restrictions, "openai").allowed).toBe(false)

    // Editing the project config is reflected immediately on reload.
    await writeFile(join(root, "repo", "opencode.jsonc"), JSON.stringify({ policies: [{ action: "provider.use", resource: "claude-agent", effect: "deny" }] }))
    const edited = await loadOpenCodePolicyFromFiles(nested, opts)
    const r = parseRestrictions(undefined).restrictions
    expect(decideProvider(edited.policy, r, "openai").allowed).toBe(false)
    expect(decideProvider(edited.policy, r, "claude-agent").allowed).toBe(false)
  })
})

describe("policy-aware recommendations and unknown quota", () => {
  test("explicitly requested denied model is blocked with no fallback or alternatives", () => {
    const config = validateRoutingConfig(baseRouting, catalog).config as RoutingConfig
    const policy = policyFor(
      [{ type: "document", path: "/home/u/.config/opencode/opencode.jsonc", info: { policies: [{ action: "provider.use", resource: "zai-coding-plan", effect: "deny" }] } }],
      parseRestrictions({ allowProviders: ["claude-agent", "openai", "zai-coding-plan"] }).restrictions,
    )
    const result = recommend({ agent: "review", model: "zai-coding-plan/glm-5.4#high" }, config, snapshot(), catalog, NOW, policy)
    expect(result.ordered).toEqual([])
    expect(result.alternatives).toEqual([])
    expect(result.warnings.join(" ")).toContain("blocked by policy")
    expect(result.warnings.join(" ")).toContain("provider.use")
    expect(result.discouraged.find((item) => item.model === "zai-coding-plan/glm-5.4#high")?.reason).toContain("policy")
  })

  test("Claude with no usage adapter is usable as explicitly unknown quota when allowed", () => {
    const layers = mergeRoutingLayers(
      [
        { path: "global", raw: baseRouting, required: true },
        {
          path: "local",
          raw: {
            version: 1,
            restrictions: { allowProviders: ["claude-agent"] },
            models: { "claude-agent/opus#medium": claudeModel },
            agents: { review: { models: ["claude-agent/opus#medium"], groups: [] } },
          },
        },
      ],
      catalog,
    )
    const config = layers.config as RoutingConfig
    const policy = policyFor([], config.restrictions)
    const result = recommend({ agent: "review" }, config, snapshot(), catalog, NOW, policy)
    expect(result.ordered.map((item) => item.model)).toEqual(["claude-agent/opus#medium"])
    expect(result.ordered[0].quotaStatus).toBe("unknown")
    expect(result.ordered[0].headroom).toBeNull()
    expect(result.ordered[0].reason).toContain("quota unknown (no usage adapter)")
    expect(result.ordered[0].alternatives).toEqual([])
    expect(recommendationText(result)).toContain("explicitly unknown")
    const text = modelCatalogText(config, snapshot(), catalog, NOW, undefined, policy)
    expect(text).toContain("claude-agent/opus#medium")
    expect(text).toContain("quota:unknown (no usage adapter)")
    expect(text).not.toContain("zai-coding-plan/glm-5.4#high")
    expect(text).not.toContain("openai/gpt-6.3-astra#medium")

    // If native policy denies the provider, unknown quota does not bypass it.
    const denied = policyFor(
      [{ type: "document", path: "/home/u/.config/opencode/opencode.jsonc", info: { policies: [{ action: "provider.use", resource: "claude-agent", effect: "deny" }] } }],
      config.restrictions,
    )
    const blocked = recommend({ agent: "review" }, config, snapshot(), catalog, NOW, denied)
    expect(blocked.ordered).toEqual([])
    expect(blocked.warnings.join(" ")).toContain("blocked by effective policy")
  })

  test("alternatives stay inside allowed providers and models", () => {
    const raw = {
      ...baseRouting,
      models: {
        ...baseRouting.models,
        "openai/gpt-6.3-astra#high": { providerSubscriptions: ["gpt"], cost: "premium", strengths: ["review"], variants: ["low", "medium", "high"] },
        "claude-agent/opus#medium": claudeModel,
        "opencode-go/hy4-flash#high": { providerSubscriptions: ["go"], cost: "cheap", strengths: ["review"], variants: ["none", "high"] },
      },
      agents: {
        review: {
          models: [
            "opencode-go/hy4-flash#high",
            "zai-coding-plan/glm-5.4#high",
            "claude-agent/opus#medium",
            "openai/gpt-6.3-astra#medium",
          ],
          groups: [],
        },
      },
    }
    const config = validateRoutingConfig(raw, catalog).config as RoutingConfig
    const policy = policyFor(
      [{ type: "document", path: "/home/u/.config/opencode/opencode.jsonc", info: { policies: [{ action: "provider.use", resource: "zai-coding-plan", effect: "deny" }, { action: "provider.use", resource: "opencode-go", effect: "deny" }] } }],
      parseRestrictions({ allowProviders: ["claude-agent", "openai"] }).restrictions,
    )
    const result = recommend({ agent: "review" }, config, snapshot(), catalog, NOW, policy)
    expect(result.ordered.map((item) => item.model).sort()).toEqual(["claude-agent/opus#medium", "openai/gpt-6.3-astra#medium"].sort())
    for (const item of result.ordered) {
      for (const alt of item.alternatives) expect(["claude-agent/opus#medium", "openai/gpt-6.3-astra#medium"]).toContain(alt)
    }
    for (const alt of result.alternatives) expect(["claude-agent/opus#medium", "openai/gpt-6.3-astra#medium"]).toContain(alt)
    expect(result.ordered.flatMap((item) => [item.model, ...item.alternatives])).not.toContain("opencode-go/hy4-flash#high")
    expect(result.ordered.flatMap((item) => [item.model, ...item.alternatives])).not.toContain("zai-coding-plan/glm-5.4#high")
  })
})

describe("restricted paths do not query excluded subscriptions", () => {
  test("plugin skips Z.AI, Go and GPT adapters and reports explicit exclusion", async () => {
    const root = await tempDir("server-restricted")
    const location = join(root, "work")
    await mkdir(join(location, ".opencode"), { recursive: true })
    const routingPath = join(root, "global-routing.jsonc")
    await writeFile(
      routingPath,
      JSON.stringify({
        version: 1,
        models: { "claude-agent/opus#medium": claudeModel },
        groups: {},
        agents: { general: { models: ["claude-agent/opus#medium"], groups: [] } },
      }),
    )
    await writeFile(
      join(location, ".opencode", "model-routing.jsonc"),
      JSON.stringify({ version: 1, restrictions: { allowProviders: ["claude-agent"] }, agents: { general: { models: ["claude-agent/opus#medium"], groups: [] } } }),
    )
    const stateRoot = join(root, "state")
    await mkdir(join(stateRoot, "opencode"), { recursive: true })
    await writeFile(join(stateRoot, "opencode", "service.json"), JSON.stringify({ url: "http://fake.local:1", password: "pw" }))
    const oldState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = stateRoot
    const realFetch = globalThis.fetch
    const subscriptionFetches: string[] = []
    let gptSpawns = 0
    globalThis.fetch = (async (input: any) => {
      const url = String(typeof input === "string" ? input : input.url)
      if (url.includes("/api/config") || url.includes("/api/model") || url.includes("/api/agent")) throw new Error("service unavailable")
      subscriptionFetches.push(url)
      throw new Error(`unexpected subscription fetch: ${url}`)
    }) as unknown as typeof fetch
    let rpc: Record<string, (input?: unknown) => Promise<any>> = {}
    const tools = new Map<string, (input: unknown, context?: any) => Promise<any>>()
    let cleanup: (() => void | Promise<void>) | undefined
    try {
      const ctx: any = {
        location: { directory: location },
        options: {
          routingConfigPath: routingPath,
          minIntervalMs: 0,
          hubMinIntervalMs: 0,
          timeoutMs: 500,
          warnEnabled: false,
          refreshAfterTurn: false,
          warnPeriodicMs: 0,
          apiKey: "test-key",
          gptSpawn: () => {
            gptSpawns++
            throw new Error("gpt adapter must not spawn")
          },
        },
        event: { subscribe: () => (async function* () { await new Promise(() => {}) })() },
        rpc: { register: async (_def: unknown, methods: Record<string, any>) => { rpc = methods; return { events: { emit: async () => {} } } } },
        tool: { transform: async (fn: (editor: any) => void) => { fn({ add: (spec: any) => tools.set(spec.name, spec.execute) }) } },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        session: { list: async () => ({ data: [] }), get: async () => undefined, synthetic: async () => ({}) },
        provider: { get: async () => ({ data: { settings: {} } }) },
        model: { list: async () => ({ data: [] }) },
      }
      cleanup = (await plugin.setup(ctx)) as (() => void | Promise<void>) | undefined
      const hub = (await rpc.getHub({ force: true })) as HubSnapshot
      expect(hub.subscriptions.every((sub) => sub.status !== "ok")).toBe(true)
      for (const id of ["zai", "go", "gpt"]) {
        const sub = hub.subscriptions.find((item) => item.id === id)
        expect(sub?.status).toBe("unavailable")
        expect(sub?.error ?? "").toContain("excluded by effective policy")
      }
      expect(subscriptionFetches).toEqual([])
      expect(gptSpawns).toBe(0)
      const usage = await rpc.getUsage({ force: true })
      expect(usage.ok).toBe(false)
      expect(usage.fetchedAt).toBe(0)
      expect(subscriptionFetches).toEqual([])

      const recommendation = await tools.get("model_recommendations")!({ agent: "general" }, { sessionID: "ses_work" })
      expect(recommendation.metadata.ordered).toEqual(["claude-agent/opus#medium"])
      expect(recommendation.metadata.policy.join(" ")).toContain("Folder routing allowlist: providers [claude-agent]")
    } finally {
      await cleanup?.()
      globalThis.fetch = realFetch
      if (oldState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = oldState
    }
  })
})
