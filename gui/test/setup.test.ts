import { describe, expect, test } from "bun:test"
import { setup } from "../src/setup.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET_5H = NOW + 4 * 3_600_000
const RESET_WEEKLY = NOW + 3 * 86_400_000
const RESET_MONTHLY = NOW + 12 * 86_400_000

function win(overrides: Record<string, unknown> = {}) {
  return {
    id: "5h", label: "5h", kind: "coding", usedPercent: 2, remainingPercent: 98,
    resetAt: RESET_5H, used: null, quota: null, remaining: null,
    limited: false, startAt: RESET_5H - 5 * 3_600_000, elapsedPercent: 20, pace: "under",
    displayOnly: false, recentRatePerHour: null, historicalAverageRatePerHour: 0.5,
    sustainableRatePerHour: 31, projectedExhaustAt: null, projectionConfidence: "none",
    rollingUncertainty: true, ...overrides,
  }
}

function subscription(id: string, name: string, windows: any[], overrides: Record<string, unknown> = {}) {
  return {
    id, name, status: "ok", level: "", windows, fetchedAt: NOW, source: "x",
    stale: false, integration: "x", ...overrides,
  }
}

function unavailable(id: string, name: string, error: string, fetchedAt = 0) {
  return {
    id, name, status: "unavailable", level: "", windows: [], error,
    fetchedAt, source: "", stale: false, integration: "x",
  }
}

function defaultHub() {
  return {
    ok: true,
    subscriptions: [
      subscription("zai", "Z.AI Coding Plan", [
        win(),
        win({ id: "weekly", label: "Weekly", usedPercent: 93, remainingPercent: 7, resetAt: RESET_WEEKLY }),
      ], { level: "max" }),
      subscription("go", "OpenCode Go", [
        win({ id: "rolling", label: "5h", usedPercent: 8, remainingPercent: 92 }),
        win({ id: "weekly", label: "Weekly", usedPercent: 69, remainingPercent: 31, resetAt: RESET_WEEKLY }),
        win({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 89, remainingPercent: 11, resetAt: RESET_MONTHLY }),
      ]),
      unavailable("gpt", "ChatGPT / Codex", "GPT quota unavailable"),
      unavailable("claude", "Claude", "excluded by effective policy: not allowed"),
    ],
    fetchedAt: NOW,
  }
}

function exhaustedHub() {
  const base = defaultHub()
  base.subscriptions[0] = subscription("zai", "Z.AI Coding Plan", [
    win({ usedPercent: 8, remainingPercent: 92 }),
    win({ id: "weekly", label: "Weekly", usedPercent: 100, remainingPercent: 0, resetAt: RESET_WEEKLY }),
  ], { level: "max" })
  base.subscriptions[2] = subscription("gpt", "ChatGPT / Codex", [
    win({ id: "weekly", label: "Weekly", usedPercent: 0, remainingPercent: 100, resetAt: RESET_WEEKLY }),
  ])
  return base
}

function codexHub(partial: "weekly" | "short" | null) {
  const base = defaultHub()
  const windows = partial === "weekly"
    ? [win({ id: "weekly", label: "Weekly", usedPercent: 29, remainingPercent: 71, resetAt: RESET_WEEKLY })]
    : partial === "short"
      ? [win({ usedPercent: 9, remainingPercent: 91 })]
      : [
          win({ usedPercent: 9, remainingPercent: 91 }),
          win({ id: "weekly", label: "Weekly", usedPercent: 29, remainingPercent: 71, resetAt: RESET_WEEKLY }),
        ]
  base.subscriptions[2] = subscription("gpt", "ChatGPT / Codex", windows)
  return base
}

type Node = { kind: string; props: any; children: Node[] }
type HarnessOptions = {
  providerId?: string
  modelId?: string
  narrow?: boolean
  hub?: ReturnType<typeof defaultHub> | null
  options?: Record<string, unknown>
}

function makeHarness(input: HarnessOptions = {}) {
  const deferred: Array<() => any> = []
  const rpcCalls: Array<{ method: string; force?: boolean }> = []
  const slots = new Map<string, any>()
  const pills = new Map<string, any>()
  const popovers = new Map<string, any>()
  const commands = new Map<string, any>()
  let rendering = false
  let firesDuringRender = 0
  let hub: any = input.hub === undefined ? defaultHub() : input.hub
  const providerId = input.providerId ?? "opencode-go"
  const modelId = input.modelId ?? "deepseek-v4.1-flash"
  let narrow = input.narrow ?? false

  ;(globalThis as any).task = {
    defer: (fn: () => any) => deferred.push(fn),
    delay: () => ({}),
    cancel: () => {},
    wait: async () => {},
    spawn: async () => {},
  }
  const createSignal = () => {
    let v = 0
    const callbacks: Array<() => void> = []
    return {
      Fire: () => {
        if (rendering) firesDuringRender++
        v++
        for (const cb of callbacks) cb()
      },
      Version: () => String(v),
      Connect: (cb: () => void) => callbacks.push(cb),
    }
  }
  const noopConnect = { Connect: (_cb: any) => {} }
  const session: any = { id: "ses_1", directory: "/home/mast", providerId, modelId, serverId: "srv_1" }
  let composerModel: any = { providerId, modelId, name: "model" }
  const pickerChanged = createSignal()
  const ctx: any = {
    options: input.options ?? {},
    GetService: (name: string) => {
      if (name === "Server") {
        return {
          RpcAsync: async (_id: string, method: string, callInput: any) => {
            rpcCalls.push({ method, force: callInput?.force })
            return { ok: true, status: 200, text: "", json: { output: method === "getHub" ? hub : { ok: false, level: "", windows: [], fetchedAt: NOW } } }
          },
          OnEvent: () => noopConnect,
          Connected: noopConnect,
        }
      }
      if (name === "System") return { Now: () => NOW }
      if (name === "Layout") return { Narrow: () => narrow }
      if (name === "Sessions") return { Routed: () => session, Get: () => session, RoutedChanged: noopConnect, Changed: noopConnect }
      if (name === "Composer") return { Model: () => composerModel, PickerChanged: pickerChanged }
      if (name === "Popover") return { IsOpen: () => false, Toggle: () => {}, Close: () => {} }
      if (name === "Toast") return { Show: () => {} }
      if (name === "I18n") return { Date: () => "12:00", Locale: () => ({ id: "en" }) }
      return {}
    },
    CreateSignal: createSignal,
    Disposing: noopConnect,
    AddSlot: (spec: any) => slots.set(spec.id, spec),
    AddPopover: (spec: any) => popovers.set(spec.id, spec),
    AddComposerPill: (spec: any) => pills.set(spec.id, spec),
    AddCommand: (spec: any) => commands.set(spec.id, spec),
  }
  const ui: any = new Proxy({}, {
    get: (_t, kind: string) => (props: any = {}, children: any[] = []) => ({
      kind,
      props: typeof props === "string" || typeof props === "number" ? { content: String(props), ...(children ?? {}) } : (props ?? {}),
      children: Array.isArray(children) ? children.filter(Boolean) : [],
    }),
  })
  const view = { Memo: (_key: string, _version: string, render: () => any) => render() }
  setup(ctx, ui)

  async function flush() {
    while (deferred.length > 0) {
      const fn = deferred.shift()!
      await fn()
    }
    await Promise.resolve()
    await Promise.resolve()
  }
  async function redraws(count: number) {
    for (let i = 0; i < count; i++) {
      rendering = true
      for (const slot of slots.values()) slot.render(view, { sessionId: "ses_1", active: true, directory: "/home/mast", compact: false })
      rendering = false
      await flush()
    }
  }
  function renderHeader(compact = false): Node {
    const slot = slots.get("model-hub")
    return slot.render(view, { sessionId: "ses_1", active: true, directory: "/home/mast", compact })
  }
  async function showPill(): Promise<any> {
    const pill = pills.get("model-hub")
    pill.show({ sessionId: "ses_1", directory: "/home/mast" })
    await flush()
    return pill.show({ sessionId: "ses_1", directory: "/home/mast" })
  }
  function renderMenu(width: number, narrowMenu: boolean): string {
    const pill = pills.get("model-hub")
    return JSON.stringify(pill.renderMenu(view, { sessionId: "ses_1", directory: "/home/mast" }))
  }
  async function setModel(nextProviderId: string, nextModelId: string, variant?: string) {
    composerModel = { providerId: nextProviderId, modelId: nextModelId, variant, name: "model" }
    session.providerId = nextProviderId
    session.modelId = nextModelId
    rendering = true
    pickerChanged.Fire()
    rendering = false
    await flush()
  }
  return {
    rpcCalls, slots, pills, popovers, commands, ui, view, redraws, flush,
    renderHeader, showPill, renderMenu, setModel,
    setNarrow: (next: boolean) => { narrow = next },
    setHub: (next: any) => { hub = next },
    firesDuringRender: () => firesDuringRender,
  }
}

function strings(node: Node): string {
  const out: string[] = []
  const walk = (n: Node) => {
    for (const value of [n.props.content, n.props.label, n.props.help, n.props.title, n.props.text]) {
      if (typeof value === "string") out.push(value)
    }
    for (const child of n.children) walk(child)
  }
  walk(node)
  return out.join("\n")
}
function walkNodes(node: Node, visit: (n: Node) => void) {
  visit(node)
  for (const child of node.children) walkNodes(child, visit)
}
function button(node: Node, key: string): Node {
  let found: Node | undefined
  walkNodes(node, (n) => { if (n.props.key === key) found = n })
  if (!found) throw new Error(`missing keyed node ${key}`)
  return found
}
function circlesOf(node: Node): Node[] {
  const list: Node[] = []
  walkNodes(node, (n) => { if (n.kind === "progressCircle") list.push(n) })
  return list
}

describe("Desktop consolidation: one model-following header, one narrow pill", () => {
  test("non-ZAI session: 15 redraws make one getHub, zero getUsage, one visible surface set", async () => {
    const h = makeHarness({ providerId: "opencode-go" })
    await h.redraws(15)
    expect(h.rpcCalls.filter((c) => c.method === "getUsage")).toHaveLength(0)
    expect(h.rpcCalls.filter((c) => c.method === "getHub")).toHaveLength(1)
    expect(h.firesDuringRender()).toBe(0)
    // Legacy Z.AI header/pill/popover removed; one hub surface remains. Backend RPC/tool names unchanged.
    expect([...h.slots.keys()]).toEqual(["model-hub"])
    expect([...h.popovers.keys()]).toEqual(["model-hub"])
    expect([...h.pills.keys()]).toEqual(["model-hub"])
    expect(h.commands.get("dashboard")?.bind).toBe("mod+shift+u")
    expect(h.commands.get("dashboard")?.slash?.name).toBe("model-hub")
    expect([...h.commands.keys()]).toEqual(["dashboard"])
    expect([...h.commands.values()].some((command) => command?.slash?.name === "zai-usage")).toBe(false)
  })

  test("ZAI session: only getHub is asked, and the single header follows the chat model", async () => {
    const h = makeHarness({ providerId: "zai-coding-plan", modelId: "glm-5.4" })
    await h.redraws(5)
    expect(h.rpcCalls.filter((c) => c.method === "getUsage")).toHaveLength(0)
    expect(h.rpcCalls.filter((c) => c.method === "getHub")).toHaveLength(1)
    const header = h.renderHeader(false)
    expect(button(header, "model-hub-ses_1").props.label).toContain("Z.AI Coding Plan")
    expect(strings(header)).toContain("Weekly 7%")
    expect(circlesOf(header).map((c) => c.props.size)).toEqual([28, 20])

    await h.setModel("opencode-go", "deepseek-v4.1-flash")
    const goHeader = h.renderHeader(false)
    expect(button(goHeader, "model-hub-ses_1").props.label).toContain("OpenCode Go")
    expect(strings(goHeader)).toContain("Weekly 31%")
    expect(button(goHeader, "model-hub-ses_1").props.label).not.toContain("Z.AI")

    // GPT is unavailable in this fixture: neutral Model Hub indicator, never Z.AI/Go quota.
    await h.setModel("openai", "gpt-6.3-22")
    const gptHeader = h.renderHeader(false)
    expect(button(gptHeader, "model-hub-ses_1").props.label).toContain("Model Hub")
    expect(button(gptHeader, "model-hub-ses_1").props.label).toContain("current model quota unavailable")
    expect(strings(gptHeader)).toContain("Model Hub")
    expect(strings(gptHeader)).not.toMatch(/\d+%/)
    expect(circlesOf(gptHeader)).toHaveLength(0)

    // Unmapped provider and policy-excluded mapped subscription are neutral too.
    await h.setModel("acme", "x")
    expect(button(h.renderHeader(false), "model-hub-ses_1").props.label).toContain("no subscription mapped to current model")
    await h.setModel("claude-agent", "opus")
    expect(button(h.renderHeader(false), "model-hub-ses_1").props.label).toContain("current model subscription excluded by policy")
    // Model switches alone do not trigger redundant quota RPCs.
    expect(h.rpcCalls.filter((c) => c.method === "getHub")).toHaveLength(1)
  })

  test("configured mapping overrides provider metadata when provided", async () => {
    const h = makeHarness({
      providerId: "acme",
      modelId: "special",
      options: { subscriptionMapping: { models: { "acme/special": ["go"] } } },
    })
    await h.redraws(2)
    const header = h.renderHeader(false)
    expect(button(header, "model-hub-ses_1").props.label).toContain("OpenCode Go")
  })

  test("weekly exhausted: header hides 5h value and inner ring, keeps weekly status/reset detail", async () => {
    const h = makeHarness({ providerId: "zai-coding-plan", modelId: "glm-5.4", hub: exhaustedHub() })
    await h.redraws(2)
    const header = h.renderHeader(false)
    expect(circlesOf(header).map((c) => c.props.size)).toEqual([28])
    expect(strings(header)).toContain("Weekly 0%")
    expect(strings(header)).not.toContain("92%")
    const headerButton = button(header, "model-hub-ses_1")
    expect(headerButton.props.help).toContain("Weekly 0% left")
    expect(headerButton.props.help).toContain("in 3d")
    expect(headerButton.props.help).toContain("5h hidden while weekly is exhausted")
    expect(headerButton.props.label).toContain("Z.AI Coding Plan")

    const compact = h.renderHeader(true)
    expect(circlesOf(compact).map((c) => c.props.size)).toEqual([28])
    expect(button(compact, "model-hub-ses_1").props.h).toBe(28)
    const compactContent: string[] = []
    walkNodes(compact, (n) => { if (typeof n.props.content === "string") compactContent.push(n.props.content) })
    expect(compactContent.join(" ")).not.toContain("Weekly 0%")
    expect(compactContent.join(" ")).not.toContain("%")

    await h.setModel("opencode-go", "deepseek-v4.1-flash")
    const goHeader = h.renderHeader(true)
    expect(circlesOf(goHeader).map((c) => c.props.size)).toEqual([28, 20])
  })

  test("narrow layout has one focused pill and one expanded Hub menu with all subscriptions", async () => {
    const h = makeHarness({ providerId: "zai-coding-plan", modelId: "glm-5.4", narrow: true, hub: exhaustedHub() })
    await h.redraws(2)
    expect([...h.pills.keys()]).toEqual(["model-hub"])
    const pill = await h.showPill()
    expect(pill.label).toBe("Z.AI 0%")
    expect(pill.label).not.toContain("92%")
    expect(pill.title).toBe("Model Hub · Z.AI Coding Plan · Weekly 0%")
    const menu = h.renderMenu(300, true)
    expect(menu).toContain("\"w\":300")
    expect(menu).toContain("model-hub-zai")
    expect(menu).toContain("model-hub-go")
    expect(menu).toContain("model-hub-gpt")
    expect(menu).toContain("ChatGPT / Codex")
    expect(menu).toContain("Claude")
    expect(menu).not.toContain("Gemini")
    // Suppressed 5h cell blank for Z.AI, genuinely absent 5h dash for partial Codex.
    expect(menu).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    // pill follows model switches without extra quota RPCs
    await h.setModel("opencode-go", "deepseek-v4.1-flash")
    const goPill = await h.showPill()
    expect(goPill.label).toBe("Go 11%")
    await h.setModel("acme", "x")
    const neutralPill = await h.showPill()
    expect(neutralPill.label).toBe("Model Hub")
    expect(neutralPill.title).toContain("no subscription mapped to current model")
    expect(h.rpcCalls.filter((c) => c.method === "getHub")).toHaveLength(1)
    expect(h.rpcCalls.filter((c) => c.method === "getUsage")).toHaveLength(0)
  })

  test("healthy and partial Codex focus honestly", async () => {
    {
      const h = makeHarness({ providerId: "openai", modelId: "gpt-6.3-astra", hub: codexHub(null) })
      await h.redraws(2)
      const header = h.renderHeader(false)
      expect(button(header, "model-hub-ses_1").props.label).toContain("ChatGPT / Codex")
      expect(strings(header)).toContain("Weekly 71%")
      expect(circlesOf(header)).toHaveLength(2)
      h.setNarrow(true)
      expect((await h.showPill()).label).toBe("GPT 71%")
    }
    {
      const h = makeHarness({ providerId: "openai", modelId: "gpt-6.3-astra", hub: codexHub("weekly") })
      await h.redraws(2)
      const header = h.renderHeader(false)
      expect(circlesOf(header)).toHaveLength(1)
      expect(strings(header)).toContain("Weekly 71%")
      h.setNarrow(true)
      expect((await h.showPill()).label).toBe("GPT 71%")
    }
    {
      const h = makeHarness({ providerId: "openai", modelId: "gpt-6.3-astra", hub: codexHub("short") })
      await h.redraws(2)
      const header = h.renderHeader(false)
      expect(circlesOf(header)).toHaveLength(1)
      expect(strings(header)).toContain("5h 91%")
      expect(strings(header)).not.toContain("Weekly 71%")
      h.setNarrow(true)
      expect((await h.showPill()).label).toBe("GPT 91%")
    }
  })
})
