import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { decorateSubscription, unavailableSubscription, type HubSnapshot } from "../hub.js"
import type { UsageWindow } from "../rpc.js"
import {
  catalogFromModelList,
  modelCatalogText,
  parseJSONC,
  parseModelRef,
  recommend,
  recommendationText,
  validateRoutingConfig,
  type CatalogModel,
  type RoutingConfig,
} from "../routing.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET_5H = NOW + 3 * 3_600_000
const RESET_WEEKLY = NOW + 4 * 86_400_000

const configText = readFileSync(new URL("../model-routing.example.jsonc", import.meta.url), "utf8")
const parsedConfig = parseJSONC(configText)
const catalog: CatalogModel[] = [
  { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", variants: ["none", "high"] },
  { id: "opencode-go/muse-ember-1.1", providerID: "opencode-go", modelID: "muse-ember-1.1", variants: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  { id: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variants: ["low", "high", "max"] },
  { id: "opencode-go/deepseek-v4.1-flash-fast", providerID: "opencode-go", modelID: "deepseek-v4.1-flash-fast", variants: ["low", "high", "max"] },
  { id: "zai-coding-plan/glm-5.4", providerID: "zai-coding-plan", modelID: "glm-5.4", variants: ["low", "high", "max"] },
  { id: "zai-coding-plan/glm-5.3-flash", providerID: "zai-coding-plan", modelID: "glm-5.3-flash", variants: ["low", "high", "max"] },
  { id: "openai/gpt-6.3-astra", providerID: "openai", modelID: "gpt-6.3-astra", variants: ["low", "medium", "high"] },
  { id: "openai/gpt-6-sol", providerID: "openai", modelID: "gpt-6-sol", variants: ["none", "low", "medium", "high", "xhigh", "max"] },
]

function window(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "5h", label: "5h", kind: "coding", usedPercent: 10, remainingPercent: 90,
    resetAt: RESET_5H, used: null, quota: null, remaining: null, ...overrides,
  }
}

function sub(overrides: Partial<Parameters<typeof decorateSubscription>[0]> = {}) {
  return {
    id: "zai", name: "Z.AI Coding Plan", status: "ok" as const, level: "max",
    windows: [window(), window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET_WEEKLY })],
    fetchedAt: NOW, source: "api.z.ai", stale: false, integration: "Z.AI monitor quota API",
    ...overrides,
  }
}

const validated = validateRoutingConfig(parsedConfig, catalog)
if (!validated.config) throw new Error(`example config invalid: ${validated.errors.join("; ")}`)
const config: RoutingConfig = validated.config

function snapshot(zaiUsed = 20, goUsed = 10, gptUsed = 10, stale = false, limited = false): HubSnapshot {
  const mk = (id: string, name: string, used: number, monthlyUsed?: number) =>
    decorateSubscription(
      sub({
        id, name,
        windows: [
          window({ usedPercent: used, remainingPercent: 100 - used, limited }),
          window({ id: "weekly", label: "Weekly", usedPercent: used, remainingPercent: 100 - used, resetAt: RESET_WEEKLY, limited }),
          ...(monthlyUsed !== undefined
            ? [window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: monthlyUsed, remainingPercent: 100 - monthlyUsed, resetAt: RESET_WEEKLY })]
            : []),
        ],
        stale,
      }),
      [],
      NOW,
    )
  return {
    ok: true,
    subscriptions: [
      mk("zai", "Z.AI Coding Plan", zaiUsed),
      mk("go", "OpenCode Go", goUsed, 0),
      mk("gpt", "ChatGPT / Codex", gptUsed),
      unavailableSubscription("gemini", "Gemini", "Gemini quota unavailable", "x", 0),
    ],
    fetchedAt: NOW,
  }
}

describe("routing config parsing and validation", () => {
  test("JSONC strips comments, trailing commas and preserves commas inside strings", () => {
    const value = parseJSONC(`{\n  // comment\n  "notes": "a, } and , ] stay",\n  "list": ["x", "y, ]",],\n}`) as Record<string, unknown>
    expect(value.notes).toBe("a, } and , ] stay")
    expect(value.list).toEqual(["x", "y, ]"])
  })

  test("model refs parse provider/model#variant", () => {
    expect(parseModelRef("opencode-go/hy4-flash#high")).toEqual({ providerID: "opencode-go", modelID: "hy4-flash", variant: "high" })
    expect(parseModelRef("bad-ref")).toBeNull()
  })

  test("example config validates with no fixed policy variables and live catalog IDs/variants", () => {
    expect(validated.valid).toBe(true)
    expect(validated.errors).toEqual([])
    expect(validated.warnings).toEqual([])
    expect(parsedConfig).not.toHaveProperty("policy")
    expect(Object.keys(config.groups)).toEqual(["cheap-strong", "strong-thinking", "3d", "quality"])
    expect(config.groups["cheap-strong"]).toEqual([
      "opencode-go/deepseek-v4.1-flash#low",
      "opencode-go/hy4-flash#high",
      "opencode-go/muse-ember-1.1#medium",
      "zai-coding-plan/glm-5.3-flash#low",
    ])
    expect(Object.keys(config.agents)).toEqual(["explore", "general", "review", "orchestrator"])
  })

  test("flags unknown models, invalid variants and deprecates legacy policy blocks", () => {
    const bad = validateRoutingConfig(
      {
        version: 1,
        policy: { zaiPrimary: true, zaiReservePercent: 75 },
        models: {
          "opencode-go/deepseek-v4.1-flash#nonexistent": { providerSubscriptions: ["go"] },
          "fake/model#low": { providerSubscriptions: ["fake"] },
        },
        groups: { broken: ["missing/model#low"] },
        agents: { explore: { models: [], groups: ["unknown-group"] } },
      },
      catalog,
    )
    expect(bad.valid).toBe(false)
    expect(bad.errors.join(" ")).toContain("unknown group")
    expect(bad.warnings.join(" ")).toContain("policy settings are ignored")
    expect(bad.warnings.join(" ")).toContain("not in the live model catalog")
    expect(bad.warnings.join(" ")).toContain("variant")
  })

  test("catalogFromModelList preserves enabled/status and handles cost arrays", () => {
    const entries = catalogFromModelList([
      { providerID: "opencode-go", id: "hy4-flash", variants: [{ id: "high" }], status: "active", enabled: true, cost: [{ input: 0.07, output: 0.281 }, { input: 0.1, output: 0.4 }] },
      { providerID: "openai", id: "gpt-6.3-astra", variants: ["high"], status: "deprecated", enabled: false, cost: { input: 8, output: 40 } },
    ])
    expect(entries[0].enabled).toBe(true)
    expect(entries[0].cost).toEqual({ input: 0.07, output: 0.281 })
    expect(entries[1].enabled).toBe(false)
    expect(entries[1].status).toBe("deprecated")
  })
})

describe("neutral advisory recommendations", () => {
  test("no subscription is preferred: equivalent models rank by ordinary preference, not provider name", () => {
    const neutral = validateRoutingConfig(
      {
        version: 1,
        models: {
          "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"], cost: "moderate", strengths: ["quality", "review"] },
          "openai/gpt-6.3-astra#high": { providerSubscriptions: ["gpt"], cost: "premium", strengths: ["quality", "review"] },
          "opencode-go/deepseek-v4.1-flash#high": { providerSubscriptions: ["go"], cost: "cheap", strengths: ["quality", "review"] },
        },
        groups: {},
        agents: {
          review: { models: ["openai/gpt-6.3-astra#high", "opencode-go/deepseek-v4.1-flash#high", "zai-coding-plan/glm-5.4#high"], groups: [] },
        },
      },
    ).config as RoutingConfig
    const hub = snapshot(10, 10, 10)
    const result = recommend({ agent: "review" }, neutral, hub, catalog, NOW)
    expect(result.ordered.map((o) => o.model)).toEqual([
      "openai/gpt-6.3-astra#high",
      "opencode-go/deepseek-v4.1-flash#high",
      "zai-coding-plan/glm-5.4#high",
    ])
    expect(recommendationText(result)).not.toContain("ZAI primary")
    expect(recommendationText(result)).not.toContain("Go spare")
  })

  test("93% used under pace is eligible — no artificial percentage demotion", () => {
    const result = recommend({ agent: "review" }, config, snapshot(93, 10, 51), catalog, NOW)
    expect(result.ordered.some((item) => item.model === "zai-coding-plan/glm-5.4#high")).toBe(true)
    expect(result.discouraged.some((d) => d.model.startsWith("zai-coding-plan/"))).toBe(false)
    expect(recommendationText(result)).not.toMatch(/reserve threshold|spread threshold|ZAI primary|Go spare/)
  })

  test("only real limited or fully exhausted windows block a subscription", () => {
    const limited = recommend({ group: "cheap-strong" }, config, snapshot(20, 10, 10, false, true), catalog, NOW)
    expect(limited.ordered).toEqual([])
    expect(limited.discouraged[0].reason).toContain("limited")
    const full = decorateSubscription(
      sub({ id: "go", name: "OpenCode Go", windows: [window({ usedPercent: 100, remainingPercent: 0 }), window({ id: "weekly", label: "Weekly", usedPercent: 100, remainingPercent: 0, resetAt: RESET_WEEKLY }), window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 0, remainingPercent: 100, resetAt: RESET_WEEKLY })] }),
      [],
      NOW,
    )
    const exhausted = recommend({ group: "cheap-strong" }, config, { ok: true, subscriptions: [full], fetchedAt: NOW }, catalog, NOW)
    expect(exhausted.ordered).toEqual([])
    expect(exhausted.discouraged[0].reason).toContain("fully exhausted")
  })

  test("review follows ordinary preferences/overrides with no mandatory reviewModel", () => {
    const review = recommend({ agent: "review", model: "openai/gpt-6.3-astra#high" }, config, snapshot(10, 10, 51), catalog, NOW)
    expect(review.ordered[0].model).toBe("openai/gpt-6.3-astra#high")
    expect(review.ordered[0].alternatives.every((alt) => alt !== "zai-coding-plan/glm-5.4#high")).toBe(false)
    // With GPT unavailable, review still follows its configured order (ZAI first here, no override needed).
    const noGpt = { ok: true, subscriptions: snapshot(10, 10, 10).subscriptions.filter((s) => s.id !== "gpt"), fetchedAt: NOW }
    const fallback = recommend({ agent: "review" }, config, noGpt, catalog, NOW)
    expect(fallback.ordered[0].model).toBe("zai-coding-plan/glm-5.4#high")
    expect(fallback.discouraged.some((d) => d.model === "openai/gpt-6.3-astra#high")).toBe(true)
  })

  test("healthy-only alternatives, disabled/deprecated catalog, unknown selectors and stale", () => {
    const partial = recommend({ agent: "general" }, config, snapshot(10, 10, 10), catalog, NOW)
    const discouraged = new Set(partial.discouraged.map((item) => item.model))
    for (const alt of partial.alternatives) expect(discouraged.has(alt)).toBe(false)
    for (const item of partial.ordered) for (const alt of item.alternatives) expect(discouraged.has(alt)).toBe(false)

    const disabledCatalog: CatalogModel[] = catalog.map((c) => (c.id === "opencode-go/hy4-flash" ? { ...c, enabled: false } : c))
    const disabled = recommend({ model: "opencode-go/hy4-flash#high" }, config, snapshot(), disabledCatalog, NOW)
    expect(disabled.discouraged[0].reason).toContain("disabled in the live catalog")
    expect(modelCatalogText(config, snapshot(), disabledCatalog, NOW)).toContain("opencode-go/hy4-flash#high [DISABLED IN CATALOG]")

    for (const input of [{ model: "nope/missing#high" }, { group: "no-such-group" }, { agent: "no-such-agent" }]) {
      const result = recommend(input, config, snapshot(), catalog, NOW)
      expect(result.ordered).toEqual([])
      expect(result.warnings.join(" ")).toContain("not in the routing config")
    }

    const stale = recommend({ agent: "general" }, config, snapshot(10, 10, 10, true), catalog, NOW)
    expect(stale.ordered).toEqual([])
    expect(stale.warnings.join(" ")).toContain("Every configured candidate is ineligible")
    expect(modelCatalogText(config, stale ? snapshot(10, 10, 10, true) : snapshot(), catalog, NOW)).toContain("unknown, never healthy")
  })

  test("model_catalog group filter restricts models and relevant agents with full details", () => {
    const text = modelCatalogText(config, snapshot(20, 10, 10), catalog, NOW, { group: "cheap-strong" })
    expect(text).toContain("4 matching of 13 configured")
    expect(text).not.toContain("zai-coding-plan/glm-5.4#high:")
    expect(text).not.toContain("openai/gpt-6.3-astra#high:")
    expect(text).toContain("Group cheap-strong:")
    expect(text).not.toContain("Group quality:")
    expect(text).toContain("Agent explore:")
    expect(text).not.toContain("Agent review:")
    expect(text).toContain("variants [none, high]")
    expect(text).toContain("weaknesses")
    expect(text).toContain("effort medium")
    expect(text).toContain("notes ")
  })
})

describe("cheap implementation, strong review and coordinator orchestrator", () => {
  test("implementation ranks capable cheap models first, explains cost fit and exposes exhausted cheap ZAI", () => {
    const hub = snapshot(100, 10, 10)
    const impl = recommend({ agent: "general", capability: "implementation" }, config, hub, catalog, NOW)
    expect(impl.ordered[0].model).toBe("opencode-go/deepseek-v4.1-flash#low")
    expect(impl.ordered[0].reason).toContain("lower-cost model fits implementation/delegation")
    expect(impl.ordered.slice(0, 3).every((item) => item.cost === "cheap")).toBe(true)
    const zaiCheap = impl.discouraged.find((item) => item.model === "zai-coding-plan/glm-5.3-flash#low")
    expect(zaiCheap?.reason).toContain("fully exhausted")
    // Explicit premium override is still honored by recommendations.
    const explicit = recommend({ agent: "general", capability: "implementation", model: "openai/gpt-6.3-astra#low" }, config, hub, catalog, NOW)
    expect(explicit.ordered[0].model).toBe("openai/gpt-6.3-astra#low")
  })

  test("review reserves strong configured review models, including GPT Sol example and high effort for deep review", () => {
    const hub = snapshot(100, 10, 10)
    const review = recommend({ agent: "review" }, config, hub, catalog, NOW)
    expect(review.ordered[0].model).toBe("openai/gpt-6-sol#medium")
    expect(review.ordered[0].cost).toBe("premium")
    const deep = recommend({ agent: "review", capability: "deep-review", complexity: "complex" }, config, hub, catalog, NOW)
    expect(deep.ordered[0].model).toBe("openai/gpt-6-sol#high")
    expect(deep.ordered[0].reason).toContain("effort high (fits)")
  })

  test("orchestrator defaults to a cheap capable coordinator and preserves explicit overrides", () => {
    const hub = snapshot(100, 10, 10)
    const orch = recommend({ agent: "orchestrator" }, config, hub, catalog, NOW)
    expect(orch.ordered[0].model).toBe("opencode-go/deepseek-v4.1-flash#low")
    expect(orch.ordered[0].reason).toContain("lower-cost model fits implementation/delegation")
    expect(orch.ordered.slice(0, 3).every((item) => item.cost === "cheap")).toBe(true)
    expect(recommendationText(orch)).not.toMatch(/ZAI primary|Go spare/)
    const explicit = recommend({ agent: "orchestrator", model: "openai/gpt-6.3-astra#medium" }, config, hub, catalog, NOW)
    expect(explicit.ordered[0].model).toBe("openai/gpt-6.3-astra#medium")
  })

  test("recommendation policy summary documents cheap implementation and strong review guidance", () => {
    const result = recommend({ agent: "general", capability: "implementation" }, config, snapshot(100, 10, 10), catalog, NOW)
    const summary = result.policySummary.join(" ")
    expect(summary).toContain("Implementation and delegating-orchestrator tasks prefer capable lower-cost models")
    expect(summary).toContain("strong/premium models stay reserved")
  })
})

describe("Astra effort tuning", () => {
  test("variant-less Astra chooses low for simple scoped, medium for ordinary review/3D, high for complex/deep/spatial", () => {
    const hub = snapshot(10, 10, 66)
    const low = recommend({ model: "openai/gpt-6.3-astra", complexity: "simple", capability: "scoped" }, config, hub, catalog, NOW)
    expect(low.ordered[0].model).toBe("openai/gpt-6.3-astra#low")
    expect(low.ordered[0].reason).toContain("effort low (fits)")

    const mediumReview = recommend({ model: "openai/gpt-6.3-astra", capability: "review" }, config, hub, catalog, NOW)
    expect(mediumReview.ordered[0].model).toBe("openai/gpt-6.3-astra#medium")
    const medium3d = recommend({ model: "openai/gpt-6.3-astra", capability: "3d" }, config, hub, catalog, NOW)
    expect(medium3d.ordered[0].model).toBe("openai/gpt-6.3-astra#medium")

    const highReasoning = recommend({ model: "openai/gpt-6.3-astra", complexity: "complex", capability: "complex-reasoning" }, config, hub, catalog, NOW)
    expect(highReasoning.ordered[0].model).toBe("openai/gpt-6.3-astra#high")
    const highSpatial = recommend({ model: "openai/gpt-6.3-astra", capability: "complex-spatial" }, config, hub, catalog, NOW)
    expect(highSpatial.ordered[0].model).toBe("openai/gpt-6.3-astra#high")
  })

  test("explicit #variant override wins regardless of effort, and no duplicate unnecessary variants", () => {
    const hub = snapshot(10, 10, 66)
    const explicit = recommend({ model: "openai/gpt-6.3-astra#high", complexity: "simple" }, config, hub, catalog, NOW)
    expect(explicit.ordered[0].model).toBe("openai/gpt-6.3-astra#high")
    const astra = Object.keys(config.models).filter((ref) => ref.startsWith("openai/gpt-6.3-astra#"))
    expect(astra).toEqual(["openai/gpt-6.3-astra#low", "openai/gpt-6.3-astra#medium", "openai/gpt-6.3-astra#high"])
    expect(config.groups["3d"]).toEqual(["openai/gpt-6.3-astra#medium", "openai/gpt-6.3-astra#high"])
  })
})

describe("weekly-only ChatGPT/Codex applicability in routing", () => {
  const confirmedBasis =
    'Official codex app-server reports planType "prolite" and only the Weekly window; 5h is not applicable to this account/quota (not exhausted or 0% remaining). Some weekly-only ChatGPT/Codex plans, such as some Pro quotas, may have no 5h limit; this establishes only this account/quota, not every Pro plan.'
  const ambiguousBasis =
    "Official codex app-server reports only the Weekly window without a sanitized planType; 5h is not reported, not confirmed non-applicable. Do not infer 5h is exhausted or 100% remaining; missing required windows keep this quota incomplete/unknown for routing."
  const weekly = (overrides: Partial<UsageWindow> = {}) =>
    window({ id: "weekly", label: "Weekly", usedPercent: 1, remainingPercent: 99, resetAt: RESET_WEEKLY, ...overrides })
  const gptSub = (overrides: Record<string, unknown> = {}) =>
    decorateSubscription(
      sub({
        id: "gpt",
        name: "ChatGPT / Codex",
        level: "",
        windows: [weekly()],
        windowApplicability: { planType: "prolite", notApplicable: ["5h"], notReported: [], basis: confirmedBasis },
        ...overrides,
      }),
      [],
      NOW,
    )
  const hubOf = (subscription: ReturnType<typeof gptSub>): HubSnapshot => ({ ok: true, subscriptions: [subscription], fetchedAt: NOW })
  const gptModel = "openai/gpt-6.3-astra#high"
  const reasonFor = (hub: HubSnapshot) => {
    const result = recommend({ model: gptModel }, config, hub, catalog, NOW)
    return { result, reason: result.discouraged.find((item) => item.model === gptModel)?.reason ?? "" }
  }

  test("confirmed weekly-only is eligible from the fresh applicable weekly window", () => {
    const { result, reason } = reasonFor(hubOf(gptSub()))
    expect(reason).toBe("")
    expect(result.ordered[0].model).toBe(gptModel)
    expect(result.ordered[0].reason).toContain("gpt 99% left")
  })

  test("confirmed weekly-only honors limited, exhausted, stale and unavailable readings", () => {
    const limited = reasonFor(hubOf(gptSub({ windows: [weekly({ usedPercent: 99, remainingPercent: 1, limited: true })] })))
    expect(limited.result.ordered).toEqual([])
    expect(limited.reason).toContain("limited")

    const exhausted = reasonFor(hubOf(gptSub({ windows: [weekly({ usedPercent: 100, remainingPercent: 0 })] })))
    expect(exhausted.result.ordered).toEqual([])
    expect(exhausted.reason).toContain("fully exhausted")

    const stale = reasonFor(hubOf({ ...gptSub(), stale: true }))
    expect(stale.result.ordered).toEqual([])
    expect(stale.reason).toContain("stale")

    const unavailable = reasonFor({ ok: true, subscriptions: [unavailableSubscription("gpt", "ChatGPT / Codex", "GPT quota unavailable", "codex app-server", NOW)], fetchedAt: NOW })
    expect(unavailable.result.ordered).toEqual([])
    expect(unavailable.reason).toContain("unavailable")
  })

  test("ambiguous weekly-only remains conservative and explains not-reported 5h", () => {
    const ambiguous = gptSub({
      windowApplicability: { planType: null, notApplicable: [], notReported: ["5h"], basis: ambiguousBasis },
    })
    const { result, reason } = reasonFor(hubOf(ambiguous))
    expect(result.ordered).toEqual([])
    expect(reason).toContain("missing required windows (5h)")
    expect(reason).toContain("5h not reported (not confirmed non-applicable)")
    expect(reason).toContain("never assumed healthy")
  })

  test("policy summary documents positive applicability versus ambiguous omissions", () => {
    const { result } = reasonFor(hubOf(gptSub()))
    expect(result.policySummary.join(" ")).toContain("positively establishes as not applicable")
    expect(result.policySummary.join(" ")).toContain("ambiguous missing windows stay incomplete")
  })
})