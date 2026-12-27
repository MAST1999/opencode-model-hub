import { describe, expect, test } from "bun:test"
import { decorateSubscription, unavailableSubscription, type HubSnapshot } from "../../hub.js"
import { formatRate, type HistoryPoint } from "../../hub.js"
import type { UsageWindow } from "../../rpc.js"
import { recommend, recommendationText, parseJSONC, validateRoutingConfig, type CatalogModel, type RoutingConfig } from "../../routing.js"
import { readFileSync } from "node:fs"
import { buildHubDetails, buildHubHeaderItem, buildHubPillView } from "../src/hubViews.js"
import { focusSummary, focusedPillText, hubCards, hubFocus, hubHeaderText, hubPillText, unavailableLines } from "../../hubFormat.js"
import { readSubscriptionMapping, subscriptionsForModel } from "../../hubDisplay.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET_5H = NOW + 4 * 3_600_000
const RESET_WEEKLY = NOW + 3 * 86_400_000 + 20 * 3_600_000
const RESET_MONTHLY = NOW + 12 * 86_400_000

function win(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return { id: "5h", label: "5h", kind: "coding", usedPercent: 1, remainingPercent: 99, resetAt: RESET_5H, used: null, quota: null, remaining: null, ...overrides }
}

/** Screenshot-like fixture: ZAI weekly 93, Go 8/69/89, GPT unavailable, Gemini hidden. */
function fixture(): HubSnapshot {
  const zai = decorateSubscription(
    {
      id: "zai", name: "Z.AI Coding Plan", status: "ok", level: "max",
      windows: [
        win(),
        win({ id: "weekly", label: "Weekly", usedPercent: 93, remainingPercent: 7, resetAt: RESET_WEEKLY }),
        win({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 30, remainingPercent: 70, resetAt: RESET_MONTHLY }),
        win({ id: "mcp", label: "MCP", kind: "mcp", usedPercent: 1, remainingPercent: 99, resetAt: RESET_WEEKLY }),
      ],
      fetchedAt: NOW, source: "api.z.ai", stale: false, integration: "Z.AI monitor quota API",
    },
    [],
    NOW,
  )
  const go = decorateSubscription(
    {
      id: "go", name: "OpenCode Go", status: "ok", level: "",
      windows: [
        win({ id: "rolling", label: "5h", usedPercent: 8, remainingPercent: 92, resetAt: RESET_5H }),
        win({ id: "weekly", label: "Weekly", usedPercent: 69, remainingPercent: 31, resetAt: RESET_WEEKLY }),
        win({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 89, remainingPercent: 11, resetAt: RESET_MONTHLY }),
      ],
      fetchedAt: NOW, source: "local-service", stale: false, integration: "OpenCode supported /api/experimental/usage/limits",
    },
    [],
    NOW,
  )
  return {
    ok: true,
    subscriptions: [
      zai,
      go,
      unavailableSubscription("gpt", "ChatGPT / Codex", "GPT quota unavailable", "OpenCode supported /api/experimental/usage/limits", 0),
      unavailableSubscription("gemini", "Gemini", "Gemini quota unavailable", "OpenCode supported /api/experimental/usage/limits", 0),
    ],
    fetchedAt: NOW,
  }
}

type Captured = { kind: string; props: Record<string, unknown>; children: Captured[] }
function stubUi(): { ui: any; nodes: Captured[] } {
  const nodes: Captured[] = []
  const make = (kind: string) => (first: any = {}, second?: any) => {
    const isText = typeof first === "string" || typeof first === "number"
    const props = isText ? { content: String(first), ...(typeof second === "object" && second !== null ? second : {}) } : (first ?? {})
    const children = Array.isArray(second) ? second.filter(Boolean) : []
    const node: Captured = { kind, props, children }
    nodes.push(node)
    return node
  }
  return {
    ui: { box: make("box"), row: make("row"), col: make("col"), text: make("text"), progressCircle: make("progressCircle"), button: make("button"), loader: make("loader") },
    nodes,
  }
}

function walk(root: Captured, visit: (node: Captured) => void): void {
  visit(root)
  for (const child of root.children) walk(child, visit)
}

function allStrings(root: Captured): string[] {
  const out: string[] = []
  walk(root, (node) => {
    if (typeof node.props.content === "string") out.push(node.props.content)
    if (typeof node.props.label === "string") out.push(node.props.label)
    if (typeof node.props.help === "string") out.push(node.props.help)
    if (typeof node.props.text === "string") out.push(node.props.text)
  })
  return out
}

function modelFor(hub: HubSnapshot): any {
  return {
    hub: () => hub,
    refreshing: () => false,
    hubRefreshing: () => false,
    refreshError: () => undefined,
    hubRefreshError: () => undefined,
    cooldownSeconds: () => 0,
    refreshHub: async () => {},
  }
}

describe("rendered Desktop Model Hub structure (screenshot fixture)", () => {
  test("three aligned providers and no fabricated GPT ring for partial quotas", () => {
    for (const narrow of [true, false]) {
      for (const partial of [true, false]) {
        const hub = fixture()
        const base = hub.subscriptions[0]!
        hub.subscriptions[2] = {
          ...base, id: "gpt", name: "ChatGPT / Codex",
          windows: base.windows.filter(w => w.id === "weekly" || (!partial && w.id === "5h")),
        }
        const { ui, nodes } = stubUi()
        buildHubDetails(ui, modelFor(hub), NOW, { at: undefined, narrow })
        const cols = nodes.filter(n => ["model-hub-zai", "model-hub-go", "model-hub-gpt"].includes(String(n.props.key)))
        expect(cols.map(n => n.props.w)).toEqual(Array(3).fill(narrow ? 62 : 96))
        expect(nodes.filter(n => n.kind === "progressCircle")).toHaveLength(partial ? 5 : 6)
        expect(cols[2]!.children[3]!.props.content).toBe(partial ? "—" : "99%")
        expect(nodes.some(n => n.props.content === "GPT quota unavailable")).toBe(false)
      }
    }
  })
  test("compact 400pt popover: large rings, tight rows, hover countdowns, one quiet GPT line", () => {
    const hub = fixture()
    const { ui, nodes } = stubUi()
    const tree = buildHubDetails(ui, modelFor(hub), NOW, { at: undefined }) as unknown as Captured
    const strings = allStrings(tree)
    const joined = strings.join("\n")

    // Tight native card, no 1310px wall.
    expect(tree.props.w).toBe(400)
    expect(tree.props.maxW).toBe(400)

    // Two concentric rings per card: 80 outer weekly, 54 inner 5h.
    const circles = nodes.filter((node) => node.kind === "progressCircle")
    expect(circles.filter((c) => c.props.size === 80)).toHaveLength(2)
    expect(circles.filter((c) => c.props.size === 54)).toHaveLength(2)
    expect(circles.find((c) => c.props.size === 54)?.props.pin).toEqual({ left: 13, top: 13 })

    expect(circles.every(c => Number(c.props.strokeWidth) <= 1.5)).toBe(true)
    expect(new Set(circles.map(c => c.props.progress)).size).toBe(2)
    const content = nodes.map(n => n.props.content)
    for (const label of ["Model Hub", "Weekly", "5h", "Monthly"]) expect(content.filter(v => v === label)).toHaveLength(1)
    expect(content).toContain("7% ↑")
    // Tight rows + small monthly line, no countdowns in visible text.
    expect(joined).toContain("Z.AI Coding Plan")
    expect(joined).toContain("OpenCode Go")
    expect(joined).toContain("Weekly")
    expect(joined).toContain("5h")
    expect(joined).toContain("7%")
    expect(joined).toContain("99%")
    expect(joined).toContain("92%")
    expect(joined).toContain("31%")
    expect(joined).toContain("Monthly")
    expect(joined).not.toContain("Faster")
    expect(joined).not.toContain("Slower")

    // Countdowns and full pace wording appear only in hover help.
    const helps = nodes.map((n) => n.props.help).filter((h): h is string => typeof h === "string").join("\n")
    expect(helps).toContain("in 3d 20h")
    expect(helps).toContain("in 4h")
    expect(helps).toContain("faster than time")
    expect(helps).toContain("slower than time")
    const visible = strings.filter((s) => !helps.includes(s)).join("\n")
    expect(visible).not.toContain("resets in")

    // One quiet unavailable line with accurate tooltip; no Gemini, no raw backend language.
    expect(strings.filter((s) => s.includes("GPT quota unavailable"))).toHaveLength(1)
    const gptLine = nodes.find((n) => n.kind === "text" && n.props.content === "GPT quota unavailable")
    expect(gptLine?.props.help).toBe("Check that Codex CLI is installed and signed in with ChatGPT")
    expect(joined).not.toContain("Gemini")
    expect(joined).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    expect(joined).not.toContain("HTTP 401")
    expect(joined).not.toContain("never assume healthy")
    expect(joined).not.toContain("display only")
    expect(joined).not.toContain("integration")
    expect(strings.filter((s) => s.includes("quota unavailable")).join(String.fromCharCode(10))).not.toMatch(/just now|\d+s ago|\dm ago/)
    expect(hubHeaderText(hub, NOW)).toContain("just now")
    expect(hubPillText(hub, NOW)).toBe("Z.AI 7% · Go 11%")

    // Header compact and narrow fallback.
    const { ui: ui2, nodes: nodes2 } = stubUi()
    const header = buildHubHeaderItem(ui2, hub, NOW, { key: "k", compact: true, open: () => {}, model: { providerId: "zai-coding-plan", modelId: "glm-5.4" } }) as unknown as Captured
    const headerCircles = nodes2.filter((n) => n.kind === "progressCircle")
    expect(headerCircles.map((c) => c.props.size)).toEqual([28, 20])
    expect(nodes2.find((n) => n.props.key === "k")?.props.h).toBe(28)
    expect(nodes2.find((n) => n.props.key === "k")?.props.label).toContain("Z.AI Coding Plan")

    const { ui: ui3, nodes: nodes3 } = stubUi()
    buildHubDetails(ui3, modelFor(hub), NOW, { at: undefined, narrow: true })
    expect(nodes3.some((n) => n.kind === "row" && n.props.justify === "center" && n.children.some((c) => c.props.key === "model-hub-zai"))).toBe(true)
    expect(buildHubPillView(hub, NOW, { providerId: "zai-coding-plan", modelId: "glm-5.4" })?.label).toBe("Z.AI 7%")
  })

  test("no empty rings when a provider has no reading", () => {
    const broken: HubSnapshot = {
      ok: true,
      subscriptions: [unavailableSubscription("zai", "Z.AI Coding Plan", "Z.AI quota unavailable", "x", 0), unavailableSubscription("gpt", "ChatGPT / Codex", "GPT quota unavailable", "x", 0)],
      fetchedAt: 0,
    }
    const { ui, nodes } = stubUi()
    const tree = buildHubDetails(ui, modelFor(broken), NOW, { at: undefined }) as unknown as Captured
    expect(nodes.filter((n) => n.kind === "progressCircle")).toHaveLength(0)
    expect(allStrings(tree).join("\n")).toContain("GPT quota unavailable")
    expect(hubHeaderText(broken, NOW)).toBe("Model Hub · No quota reading")
    expect(unavailableLines(broken).map((l) => l.text)).toEqual(["Z.AI quota unavailable", "GPT quota unavailable"])
  })

  test("previous sustainable and eligible-only recommendation results still hold on this fixture", () => {
    const hub = fixture()
    const weekly = hub.subscriptions[0].windows.find((w) => w.id === "weekly")!
    expect(weekly.sustainableRatePerHour).toBeCloseTo(7 / 92, 4)
    expect(weekly.historicalAverageRatePerHour).toBeCloseTo(93 / 76, 4)
    expect(formatRate(weekly.sustainableRatePerHour)).toBe("0.076%/h")
    // With explicit asymmetric history, historical average stays separate.
    const history: HistoryPoint[] = [
      { at: NOW - 7 * 86_400_000 * 0.4, subscriptionID: "zai", windowID: "weekly", usedPercent: 30, resetAt: RESET_WEEKLY, limited: false },
      { at: NOW, subscriptionID: "zai", windowID: "weekly", usedPercent: 93, resetAt: RESET_WEEKLY, limited: false },
    ]
    const withHistory = decorateSubscription({ ...hub.subscriptions[0], windows: hub.subscriptions[0].windows as UsageWindow[] }, history, NOW)
    const hw = withHistory.windows.find((w) => w.id === "weekly")!
    expect(hw.historicalAverageRatePerHour).toBeGreaterThan(1)
    expect(hw.sustainableRatePerHour).toBeCloseTo(7 / 92, 4)

    const catalog: CatalogModel[] = [
      { id: "zai-coding-plan/glm-5.4", providerID: "zai-coding-plan", modelID: "glm-5.4", variants: ["low", "high", "max"] },
      { id: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variants: ["low", "high", "max"] },
      { id: "opencode-go/muse-ember-1.1", providerID: "opencode-go", modelID: "muse-ember-1.1", variants: ["medium"] },
      { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", variants: ["none", "high"] },
      { id: "opencode-go/deepseek-v4.1-flash-fast", providerID: "opencode-go", modelID: "deepseek-v4.1-flash-fast", variants: ["low"] },
      { id: "openai/gpt-6.3-astra", providerID: "openai", modelID: "gpt-6.3-astra", variants: ["high"] },
    ]
    const config = validateRoutingConfig(parseJSONC(readFileSync(new URL("../../model-routing.example.jsonc", import.meta.url), "utf8")), catalog).config as RoutingConfig
    const rec = recommend({ agent: "review" }, config, hub, catalog, NOW)
    const discouraged = new Set(rec.discouraged.map((d) => d.model))
    expect(rec.ordered.every((item) => !discouraged.has(item.model))).toBe(true)
    expect(recommendationText(rec)).toContain("Eligible recommendations:")
  })
})

describe("rendered lifecycle: loading, failure, stale, cooldown, narrow", () => {
  function modelForState(state: {
    hub: HubSnapshot | null
    hubRefreshError?: string
    refreshing?: boolean
    cooldown?: number
  }): any {
    return {
      hub: () => state.hub,
      refreshing: () => state.refreshing ?? false,
      hubRefreshing: () => false,
      refreshError: () => undefined,
      hubRefreshError: () => state.hubRefreshError,
      cooldownSeconds: () => state.cooldown ?? 0,
      refreshHub: async () => {},
    }
  }

  test("loading is distinct from unavailable and keeps an accurate muted retry", () => {
    const { ui, nodes } = stubUi()
    const tree = buildHubDetails(ui, modelForState({ hub: null }), NOW, { at: undefined }) as unknown as Captured
    const joined = allStrings(tree).join("\n")
    expect(joined).toContain("Model Hub")
    expect(joined).toContain("Loading usage…")
    expect(joined).not.toContain("quota unavailable")
    expect(nodes.some((n) => n.kind === "loader")).toBe(true)
    const btn = nodes.find((n) => n.kind === "button" && n.props.key === "model-hub-refresh")
    expect(btn?.props.text).toBe("Refresh")
    expect(btn?.props.disabled).toBe(false)
    expect(hubHeaderText(null, NOW)).toBe("Model Hub · Loading…")
  })

  test("initial failure shows one quiet Retry and retains error status", () => {
    const failed: HubSnapshot = { ok: false, subscriptions: [], fetchedAt: 0, error: "rpc failed" }
    const { ui, nodes } = stubUi()
    const tree = buildHubDetails(ui, modelForState({ hub: failed, hubRefreshError: "rpc failed" }), NOW, { at: undefined }) as unknown as Captured
    const joined = allStrings(tree).join("\n")
    expect(joined).toContain("Usage temporarily unavailable")
    expect(joined).not.toContain("Last refresh failed")
    expect(joined).not.toContain("rpc failed")
    expect(joined).not.toMatch(/HTTP \d{3}/)
    const btn = nodes.find((n) => n.kind === "button" && n.props.key === "model-hub-refresh")
    expect(btn?.props.text).toBe("Retry")
    expect(btn?.props.disabled).toBe(false)
    expect(hubHeaderText(failed, NOW)).toBe("Model Hub · No quota reading")
  })

  test("stale last-good cards keep rings with muted age; no duplicate unavailable line", () => {
    const base = fixture()
    const staleHub: HubSnapshot = {
      ...base,
      subscriptions: base.subscriptions.slice(0, 2).map((sub) => ({ ...sub, stale: true, fetchedAt: NOW - 5 * 60_000 })),
      fetchedAt: NOW - 5 * 60_000,
    }
    const { ui, nodes } = stubUi()
    const tree = buildHubDetails(ui, modelForState({ hub: staleHub }), NOW, { at: undefined }) as unknown as Captured
    const joined = allStrings(tree).join("\n")
    expect(nodes.filter((n) => n.kind === "progressCircle" && n.props.size === 80)).toHaveLength(2)
    expect(joined).toContain("5m ago · last reading")
    expect(joined).not.toContain("quota unavailable")
    expect(hubHeaderText(staleHub, NOW)).toContain("last reading")
  })

  test("cooldown disables manual refresh and explains the wait", () => {
    const { ui, nodes } = stubUi()
    const tree = buildHubDetails(ui, modelForState({ hub: fixture(), cooldown: 25 }), NOW, { at: undefined }) as unknown as Captured
    const joined = allStrings(tree).join("\n")
    const btn = nodes.find((n) => n.kind === "button" && n.props.key === "model-hub-refresh")
    expect(btn?.props.disabled).toBe(true)
    expect(btn?.props.text).toBe("Retry in 25s")
    expect(btn?.props.help).toBe("Waiting before the next retry")
    expect(joined).toContain("Retry in 25s")
  })

  test("Go monthly 89% uses danger tone and hover carries concise rates/projection/rolling note", () => {
    const hub = fixture()
    const { ui, nodes } = stubUi()
    buildHubDetails(ui, modelForState({ hub }), NOW, { at: undefined })
    const monthly = nodes.find((n) => n.kind === "text" && n.props.content === "11%")
    expect(monthly?.props.color).toBe("status-danger")
    const helps = nodes.map((n) => n.props.help).filter((h): h is string => typeof h === "string").join("\n")
    expect(helps).toContain("sustainable 0.076%/h")
    expect(helps).toContain("5h rolling window, estimate only")
  })

  test("narrow comparison menu and hub pill view", () => {
    const hub = fixture()
    const { ui, nodes } = stubUi()
    buildHubDetails(ui, modelForState({ hub }), NOW, { at: undefined, narrow: true })
    const comparison = nodes.find((n) => n.kind === "row" && n.props.justify === "center" && n.children.some((c) => c.props.key === "model-hub-zai"))
    expect(comparison).toBeDefined()
    expect(comparison?.children.some((c) => c.props.key === "model-hub-go")).toBe(true)
    const zaiModel = { providerId: "zai-coding-plan", modelId: "glm-5.4" }
    const goModel = { providerId: "opencode-go", modelId: "deepseek-v4.1-flash" }
    expect(buildHubPillView(hub, NOW, zaiModel)?.label).toBe("Z.AI 7%")
    expect(buildHubPillView(hub, NOW, goModel)?.label).toBe("Go 11%")
    // Unmapped/unknown model: neutral Model Hub pill, never another family's quota.
    expect(buildHubPillView(hub, NOW)?.label).toBe("Model Hub")
    expect(buildHubPillView(hub, NOW, { providerId: "acme", modelId: "m" })?.label).toBe("Model Hub")
    expect(buildHubPillView(null, NOW)?.label).toBe("Model Hub")
    const empty = { ok: false, subscriptions: [], fetchedAt: 0 }
    expect(buildHubPillView(empty, NOW, zaiModel)?.label).toBe("Model Hub")
  })
})

describe("model-following indicator, weekly-exhausted suppression and honest Codex", () => {
  function subscription(id: string, name: string, windows: UsageWindow[], overrides: Record<string, unknown> = {}) {
    return decorateSubscription(
      { id, name, status: "ok", level: "", windows, fetchedAt: NOW, source: "x", stale: false, integration: "x", ...overrides } as any,
      [],
      NOW,
    )
  }

  function exhaustedHub(): HubSnapshot {
    return {
      ok: true,
      subscriptions: [
        subscription("zai", "Z.AI Coding Plan", [
          win({ usedPercent: 8, remainingPercent: 92 }),
          win({ id: "weekly", label: "Weekly", usedPercent: 100, remainingPercent: 0, resetAt: RESET_WEEKLY }),
        ]),
        subscription("go", "OpenCode Go", [
          win({ id: "rolling", label: "5h", usedPercent: 8, remainingPercent: 92 }),
          win({ id: "weekly", label: "Weekly", usedPercent: 69, remainingPercent: 31, resetAt: RESET_WEEKLY }),
          win({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 5, remainingPercent: 95, resetAt: RESET_MONTHLY }),
        ]),
        subscription("gpt", "ChatGPT / Codex", [
          win({ id: "weekly", label: "Weekly", usedPercent: 0, remainingPercent: 100, resetAt: RESET_WEEKLY }),
        ]),
      ],
      fetchedAt: NOW,
    }
  }

  test("provider + configured mapping follows the active model and never fills gaps from another family", () => {
    expect(subscriptionsForModel({ providerId: "zai-coding-plan", modelId: "glm-5.4" })).toEqual(["zai"])
    expect(subscriptionsForModel({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash" })).toEqual(["go"])
    expect(subscriptionsForModel({ providerId: "openai", modelId: "gpt-6.3-astra" })).toEqual(["gpt"])
    expect(subscriptionsForModel({ providerId: "claude-agent", modelId: "opus" })).toEqual(["claude"])
    expect(subscriptionsForModel({ providerId: "acme", modelId: "x" })).toEqual([])
    expect(subscriptionsForModel({ providerId: "openrouter", modelId: "openai/gpt" })).toEqual([])
    expect(subscriptionsForModel({ providerId: "Acme-Quota", modelId: "m" }, { providerIDs: ["acme-quota"] })).toEqual(["zai"])

    const mapping = readSubscriptionMapping({
      subscriptionMapping: {
        providers: { "my-gateway": ["gpt"] },
        models: { "opencode-go/special#high": ["zai"], "opencode-go/other": ["go"] },
      },
    })
    expect(subscriptionsForModel({ providerId: "my-gateway", modelId: "x" }, { mapping })).toEqual(["gpt"])
    expect(subscriptionsForModel({ providerId: "opencode-go", modelId: "special", variant: "high" }, { mapping })).toEqual(["zai"])
    expect(subscriptionsForModel({ providerId: "opencode-go", modelId: "other" }, { mapping })).toEqual(["go"])
    expect(subscriptionsForModel({ providerId: "zai-coding-plan", modelId: "glm" }, { mapping: { providers: { "zai-coding-plan": [] } } })).toEqual([])
  })

  test("hubFocus is neutral for unmapped, excluded, unavailable and unreadable models", () => {
    const base = fixture()
    const excluded = unavailableSubscription("claude", "Claude", "excluded by effective policy: not allowed", "OpenCode policy", 0)
    const hub: HubSnapshot = { ...base, subscriptions: [...base.subscriptions, excluded] }
    const zai = hubFocus(hub, NOW, { providerId: "zai-coding-plan", modelId: "glm-5.4" })
    expect(zai.reason).toBe("focused")
    expect(zai.card?.id).toBe("zai")
    expect(zai.neutral).toBe(false)
    const go = hubFocus(hub, NOW, { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" })
    expect(go.card?.id).toBe("go")
    const gpt = hubFocus(hub, NOW, { providerId: "openai", modelId: "gpt-6.3-astra" })
    expect(gpt).toMatchObject({ reason: "unavailable", card: null, neutral: true })
    const claude = hubFocus(hub, NOW, { providerId: "claude-agent", modelId: "opus" })
    expect(claude).toMatchObject({ reason: "excluded", card: null, neutral: true })
    const unmapped = hubFocus(hub, NOW, { providerId: "acme", modelId: "x" })
    expect(unmapped).toMatchObject({ reason: "unmapped", card: null, neutral: true })
    const loading = hubFocus(null, NOW, { providerId: "zai-coding-plan", modelId: "glm-5.4" })
    expect(loading).toMatchObject({ reason: "loading", card: null, neutral: true })
    // Mapped model whose own subscription is unavailable is neutral even when another family is healthy.
    const onlyGo = { ...base, subscriptions: [base.subscriptions[1]!, unavailableSubscription("zai", "Z.AI Coding Plan", "temporarily unavailable", "x", 0)] }
    const zaiMissing = hubFocus(onlyGo, NOW, { providerId: "zai-coding-plan", modelId: "glm-5.4" })
    expect(zaiMissing).toMatchObject({ reason: "unavailable", card: null, neutral: true })
    // No cross-family fallback for a GPT model when only Z.AI and Go are readable.
    const gptMissing = hubFocus(base, NOW, { providerId: "openai", modelId: "gpt-6.3-astra" })
    expect(gptMissing.card).toBeNull()
    expect(gptMissing.neutral).toBe(true)
    const noReading = hubFocus(
      { ok: true, subscriptions: [subscription("zai", "Z.AI Coding Plan", [win({ id: "mcp", label: "MCP", kind: "mcp", remainingPercent: 99 })])], fetchedAt: NOW },
      NOW,
      { providerId: "zai-coding-plan", modelId: "glm-5.4" },
    )
    expect(noReading).toMatchObject({ reason: "no-reading", card: null, neutral: true })
  })

  test("weekly exhausted hides 5h value and inner ring while retaining weekly status/reset detail", () => {
    const hub = exhaustedHub()
    const cards = hubCards(hub, NOW)
    const zaiCard = cards.find((card) => card.id === "zai")!
    expect(zaiCard.weeklyExhausted).toBe(true)
    expect(zaiCard.shortSuppressed).toBe(true)
    expect(zaiCard.shortVisible).toBe(false)
    expect(zaiCard.shortHiddenReason).toBe("suppressed")
    expect(zaiCard.weeklyPace).toBe("limited")
    expect(zaiCard.weeklyCue).toBe("Limit")
    expect(zaiCard.hover).toContain("limit reached")
    expect(zaiCard.rings).toHaveLength(2) // outer weekly ring + pace, no inner ring
    expect(zaiCard.rings).not.toContain("●")
    expect(zaiCard.hover).toContain("Weekly 0% left")
    expect(zaiCard.hover).toContain("5h hidden while weekly is exhausted")
    expect(zaiCard.hover).not.toContain("92% left")
    // Genuinely absent 5h remains unavailable, not suppressed.
    const gptCard = cards.find((card) => card.id === "gpt")!
    expect(gptCard.shortPresent).toBe(false)
    expect(gptCard.shortSuppressed).toBe(false)
    expect(gptCard.shortHiddenReason).toBe("unavailable")
    expect(gptCard.weeklyRemaining).toBe(100)
    // Only the exhausted card loses its inner ring; healthy Go keeps both; partial Codex keeps one.
    const { ui, nodes } = stubUi()
    buildHubDetails(ui, modelFor(hub), NOW, { at: undefined })
    const zaiCol = nodes.find((n) => n.props.key === "model-hub-zai")!
    const goCol = nodes.find((n) => n.props.key === "model-hub-go")!
    const gptCol = nodes.find((n) => n.props.key === "model-hub-gpt")!
    const circlesIn = (node: Captured) => {
      const found: Captured[] = []
      walk(node, (child) => { if (child.kind === "progressCircle") found.push(child) })
      return found
    }
    expect(circlesIn(zaiCol)).toHaveLength(1)
    expect(circlesIn(goCol)).toHaveLength(2)
    expect(circlesIn(gptCol)).toHaveLength(1)
    const zaiShortCell = zaiCol.children[3]!
    expect(zaiShortCell.props.content).toBe("") // suppressed: blank, not a dash
    expect(gptCol.children[3]!.props.content).toBe("—") // genuinely unavailable
    expect(zaiCol.children[2]!.props.content).toContain("0%")

    // Header follows Z.AI: one ring, Weekly 0% text, no 5h value; detail retains reset.
    const { ui: helloUi, nodes: headerNodes } = stubUi()
    const header = buildHubHeaderItem(helloUi, hub, NOW, {
      key: "k", compact: false, open: () => {}, model: { providerId: "zai-coding-plan", modelId: "glm-5.4" },
    }) as unknown as Captured
    const headerCircles = headerNodes.filter((n) => n.kind === "progressCircle")
    expect(headerCircles.map((c) => c.props.size)).toEqual([28])
    expect(headerNodes.some((n) => n.props.content === "Weekly 0%")).toBe(true)
    expect(JSON.stringify(header)).not.toContain("92%")
    const headerButton = headerNodes.find((n) => n.props.key === "k")!
    expect(headerButton.props.help).toContain("Weekly 0% left")
    expect(headerButton.props.help).toContain("in 3d 20h")
    expect(headerButton.props.help).toContain("5h hidden while weekly is exhausted")

    // Compact headers and the focused pill show the same focus.
    const { ui: compactUi, nodes: compactNodes } = stubUi()
    buildHubHeaderItem(compactUi, hub, NOW, { key: "c", compact: true, open: () => {}, model: { providerId: "zai-coding-plan", modelId: "glm-5.4" } })
    expect(compactNodes.filter((n) => n.kind === "progressCircle")).toHaveLength(1)
    expect(compactNodes.some((n) => n.props.content === "Weekly 0%")).toBe(false)
    expect(buildHubPillView(hub, NOW, { providerId: "zai-coding-plan", modelId: "glm-5.4" })?.label).toBe("Z.AI 0%")
    expect(buildHubPillView(hub, NOW, { providerId: "opencode-go", modelId: "deepseek-v4.1-flash" })?.label).toBe("Go 31%")
    expect(buildHubPillView(hub, NOW, { providerId: "openai", modelId: "gpt-6.3-astra" })?.label).toBe("GPT 100%")
    // Neutral when the model is unmapped or the mapped subscription has no usable reading.
    const neutral = buildHubPillView(hub, NOW, { providerId: "acme", modelId: "x" })
    expect(neutral?.label).toBe("Model Hub")
    expect(neutral?.label).not.toContain("Z.AI")
    const { ui: neutralUi, nodes: neutralNodes } = stubUi()
    buildHubHeaderItem(neutralUi, hub, NOW, { key: "n", compact: false, open: () => {}, model: { providerId: "acme", modelId: "x" } })
    expect(neutralNodes.filter((n) => n.kind === "progressCircle")).toHaveLength(0)
    expect(neutralNodes.some((n) => n.props.content === "Model Hub")).toBe(true)
  })

  test("weekly reset restores the 5h row/ring and healthy or partial Codex stays honest", () => {
    const restored = subscription("zai", "Z.AI Coding Plan", [
      win({ usedPercent: 8, remainingPercent: 92 }),
      win({ id: "weekly", label: "Weekly", usedPercent: 0, remainingPercent: 100, resetAt: RESET_WEEKLY }),
    ])
    const [card] = hubCards({ ok: true, subscriptions: [restored], fetchedAt: NOW }, NOW)
    expect(card.weeklyExhausted).toBe(false)
    expect(card.shortVisible).toBe(true)
    expect(card.rings).toHaveLength(3)
    expect(focusSummary(card)).toBe("5h 92%")
    expect(focusedPillText(card)).toBe("Z.AI 92%")

    const fullGpt = subscription("gpt", "ChatGPT / Codex", [
      win({ usedPercent: 9, remainingPercent: 91 }),
      win({ id: "weekly", label: "Weekly", usedPercent: 29, remainingPercent: 71, resetAt: RESET_WEEKLY }),
    ])
    const [fullCard] = hubCards({ ok: true, subscriptions: [fullGpt], fetchedAt: NOW }, NOW)
    expect(fullCard.partial).toBe(false)
    expect(fullCard.shortVisible).toBe(true)
    expect(fullCard.rings).toHaveLength(3)
    expect(focusSummary(fullCard)).toBe("Weekly 71%")

    const partialWeekly = subscription("gpt", "ChatGPT / Codex", [
      win({ id: "weekly", label: "Weekly", usedPercent: 0, remainingPercent: 100, resetAt: RESET_WEEKLY }),
    ])
    const [partialCard] = hubCards({ ok: true, subscriptions: [partialWeekly], fetchedAt: NOW }, NOW)
    expect(partialCard.partial).toBe(true)
    expect(partialCard.weeklyPresent).toBe(true)
    expect(partialCard.shortPresent).toBe(false)
    expect(partialCard.shortHiddenReason).toBe("unavailable")
    expect(partialCard.shortSuppressed).toBe(false)
    expect(partialCard.rings).toHaveLength(3)
    expect(partialCard.rings[1]).toBe("·")
  })
})
