import { describe, expect, test } from "bun:test"
import { setup } from "../src/setup.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET = NOW + 4 * 3_600_000

const hubFixture = {
  ok: true,
  subscriptions: [
    {
      id: "zai", name: "Z.AI Coding Plan", status: "ok", level: "max",
      windows: [
        { id: "5h", label: "5h", kind: "coding", usedPercent: 2, remainingPercent: 98, resetAt: RESET, used: null, quota: null, remaining: null, limited: false, startAt: RESET - 5 * 3_600_000, elapsedPercent: 20, pace: "under", displayOnly: false, recentRatePerHour: null, historicalAverageRatePerHour: 0.5, sustainableRatePerHour: 31, projectedExhaustAt: null, projectionConfidence: "none", rollingUncertainty: true },
        { id: "weekly", label: "Weekly", kind: "coding", usedPercent: 93, remainingPercent: 7, resetAt: NOW + 3 * 86_400_000, used: null, quota: null, remaining: null, limited: false, startAt: NOW - 4 * 86_400_000, elapsedPercent: 57, pace: "ahead", displayOnly: false, recentRatePerHour: null, historicalAverageRatePerHour: 1.3, sustainableRatePerHour: 0.07, projectedExhaustAt: RESET, projectionConfidence: "low", rollingUncertainty: false },
      ],
      fetchedAt: NOW, source: "api.z.ai", stale: false, integration: "Z.AI monitor quota API",
    },
    {
      id: "gpt", name: "ChatGPT / Codex", status: "unavailable", level: "", windows: [],
      error: "GPT quota unavailable", fetchedAt: 0, source: "", stale: false, integration: "OpenCode supported /api/experimental/usage/limits",
    },
  ],
  fetchedAt: NOW,
}

const zaiFixture = {
  ok: true, level: "max", fetchedAt: NOW, source: "api.z.ai",
  windows: [
    { id: "5h", label: "5h", kind: "coding", usedPercent: 2, remainingPercent: 98, resetAt: RESET, used: null, quota: null, remaining: null },
    { id: "weekly", label: "Weekly", kind: "coding", usedPercent: 93, remainingPercent: 7, resetAt: NOW + 3 * 86_400_000, used: null, quota: null, remaining: null },
  ],
}

type Node = { kind: string; props: any; children: Node[] }

function makeHarness(providerId: string, narrow: boolean) {
  const deferred: Array<() => any> = []
  const rpcCalls: Array<{ method: string; force?: boolean }> = []
  const slots = new Map<string, any>()
  const pills = new Map<string, any>()
  const popovers = new Map<string, any>()
  const commands = new Map<string, any>()
  let rendering = false
  let firesDuringRender = 0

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
  const session = { id: "ses_1", directory: "/home/mast", providerId, serverId: "srv_1" }
  const ctx: any = {
    options: {},
    GetService: (name: string) => {
      if (name === "Server") {
        return {
          RpcAsync: async (_id: string, method: string, input: any) => {
            rpcCalls.push({ method, force: input?.force })
            return { ok: true, status: 200, text: "", json: { output: method === "getHub" ? hubFixture : zaiFixture } }
          },
          OnEvent: () => noopConnect,
          Connected: noopConnect,
        }
      }
      if (name === "System") return { Now: () => NOW }
      if (name === "Layout") return { Narrow: () => narrow }
      if (name === "Sessions") return { Routed: () => session, Get: () => session, RoutedChanged: noopConnect, Changed: noopConnect }
      if (name === "Composer") return { Model: () => ({ providerId }), PickerChanged: noopConnect }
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
  return { rpcCalls, slots, pills, popovers, commands, ui, view, redraws, flush, firesDuringRender: () => firesDuringRender }
}

describe("Desktop setup harness: independent surfaces and no RPC loops", () => {
  test("non-ZAI session: 15 redraws make exactly one getHub call and zero getUsage calls", async () => {
    const h = makeHarness("opencode-go", false)
    await h.redraws(15)
    expect(h.rpcCalls.filter((c) => c.method === "getUsage")).toHaveLength(0)
    expect(h.rpcCalls.filter((c) => c.method === "getHub")).toHaveLength(1)
    expect(h.firesDuringRender()).toBe(0)
    expect(h.slots.has("usage")).toBe(true)
    expect(h.slots.has("model-hub")).toBe(true)
    expect(h.commands.get("dashboard")?.bind).toBe("mod+shift+u")
    expect(h.commands.get("dashboard")?.slash?.name).toBe("model-hub")
  })

  test("ZAI session: 15 redraws make one getUsage and one getHub call", async () => {
    const h = makeHarness("zai-coding-plan", false)
    await h.redraws(15)
    expect(h.rpcCalls.filter((c) => c.method === "getUsage")).toHaveLength(1)
    expect(h.rpcCalls.filter((c) => c.method === "getHub")).toHaveLength(1)
    expect(h.firesDuringRender()).toBe(0)
  })

  test("narrow layout wires the hub composer pill and compact menu", async () => {
    const h = makeHarness("opencode-go", true)
    await h.redraws(3)
    const hubPill = h.pills.get("model-hub")
    expect(hubPill).toBeDefined()
    hubPill.show({ sessionId: "ses_1", directory: "/home/mast" })
    await h.flush()
    const pill = hubPill.show({ sessionId: "ses_1", directory: "/home/mast" })
    expect(pill.label).toContain("Z.AI 7%")
    expect(pill.label).not.toContain("HTTP 401")
    const menu = hubPill.renderMenu(h.view, { sessionId: "ses_1", directory: "/home/mast" }) as Node
    const joined = JSON.stringify(menu)
    expect(menu.props.w).toBe(300)
    expect(joined).toContain("model-hub-zai")
    expect(joined).toContain("Z.AI Coding Plan")
    expect(joined).toContain("GPT quota unavailable")
    expect(joined).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    expect(h.rpcCalls.filter((c) => c.method === "getUsage")).toHaveLength(0)
    expect(h.rpcCalls.filter((c) => c.method === "getHub")).toHaveLength(1)
  })
})