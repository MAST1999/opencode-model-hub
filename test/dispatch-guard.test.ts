import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decorateSubscription, type HubSnapshot } from "../hub.js"
import { checkDispatchGuard, inferModelSubscriptions, modelRefString, resolveSubagentModel } from "../dispatchGuard.js"
import { parseJSONC, validateRoutingConfig, type RoutingConfig } from "../routing.js"
import plugin from "../index.js"
import type { UsageWindow } from "../rpc.js"

const NOW = Date.UTC(2026, 11, 27, 12, 0, 0)
const RESET = NOW + 3 * 86_400_000

function window(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "5h", label: "5h", kind: "coding", usedPercent: 10, remainingPercent: 90,
    resetAt: NOW + 3_600_000, used: null, quota: null, remaining: null,
    ...overrides,
  }
}

function subscription(id: string, name: string, windows: UsageWindow[], overrides: Record<string, unknown> = {}) {
  return decorateSubscription({
    id, name, status: "ok", level: "max", windows, fetchedAt: NOW,
    source: "test", stale: false, integration: "test",
    ...overrides,
  } as any, [], NOW)
}

function hubWith(subscriptions: HubSnapshot["subscriptions"]): HubSnapshot {
  return { ok: true, subscriptions, fetchedAt: NOW }
}

function healthy(id: string, name: string, monthly = false) {
  return subscription(id, name, [
    window(),
    window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET }),
    ...(monthly ? [window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 10, remainingPercent: 90, resetAt: RESET })] : []),
  ])
}

const config = validateRoutingConfig({
  version: 1,
  models: {
    "opencode-go/deepseek-v4.1-flash#low": { providerSubscriptions: ["go"], cost: "cheap", strengths: ["implementation"] },
    "zai-coding-plan/glm-5.4#high": { providerSubscriptions: ["zai"], cost: "moderate", strengths: ["review"] },
    "openai/gpt-6.3-astra#medium": { providerSubscriptions: ["gpt"], cost: "premium", strengths: ["review"] },
    "claude-agent/opus#medium": { providerSubscriptions: [], quota: "unknown", cost: "premium" },
  },
  groups: {},
  agents: {},
}).config as RoutingConfig

describe("dispatch guard pure resolution and inference", () => {
  test("modelRefString accepts tool strings and Session/Agent Model.Ref objects", () => {
    expect(modelRefString("opencode-go/deepseek-v4.1-flash#low")).toBe("opencode-go/deepseek-v4.1-flash#low")
    expect(modelRefString({ providerID: "zai-coding-plan", id: "glm-5.3-flash", variant: "low" })).toBe("zai-coding-plan/glm-5.3-flash#low")
    expect(modelRefString({ providerID: "opencode-go", modelID: "hy4-flash" })).toBe("opencode-go/hy4-flash")
    expect(modelRefString("")).toBeNull()
    expect(modelRefString("not-a-ref")).toBeNull()
    expect(modelRefString(null)).toBeNull()
  })

  test("resolveSubagentModel mirrors explicit > continuation/agent > parent session rules", () => {
    const explicit = "opencode-go/hy4-flash#high"
    const zaiAgent = { providerID: "zai-coding-plan", id: "glm-5.3-flash", variant: "low" }
    const parent = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" }
    expect(resolveSubagentModel({ explicit, agentModel: zaiAgent, sessionModel: parent })).toBe(explicit)
    expect(resolveSubagentModel({ agentModel: zaiAgent, sessionModel: parent })).toBe("zai-coding-plan/glm-5.3-flash#low")
    expect(resolveSubagentModel({ sessionModel: parent })).toBe("opencode-go/deepseek-v4.1-flash#low")
    expect(resolveSubagentModel({ continuationModel: parent, sameAgent: true })).toBe("opencode-go/deepseek-v4.1-flash#low")
    expect(resolveSubagentModel({ continuationModel: parent, agentModel: zaiAgent, sameAgent: true })).toBe("opencode-go/deepseek-v4.1-flash#low")
    expect(resolveSubagentModel({ continuationModel: parent, agentModel: zaiAgent, sameAgent: false })).toBe("zai-coding-plan/glm-5.3-flash#low")
    expect(resolveSubagentModel({ continuationModel: parent, sameAgent: false })).toBe("opencode-go/deepseek-v4.1-flash#low")
  })

  test("inferModelSubscriptions uses routing config then provider fallback, never guessing unknown", () => {
    expect(inferModelSubscriptions("zai-coding-plan/glm-5.4#high", config)).toEqual(["zai"])
    expect(inferModelSubscriptions("opencode-go/hy4-flash#high", config)).toEqual(["go"])
    expect(inferModelSubscriptions("openai/gpt-6-sol#high", config)).toEqual(["gpt"])
    expect(inferModelSubscriptions("claude-agent/opus#medium", config)).toEqual([])
    expect(inferModelSubscriptions("weird/model#low", config)).toEqual([])
  })
})

describe("dispatch guard blocks only fresh actual exhaustion or limited", () => {
  const opts = { modelRef: "opencode-go/deepseek-v4.1-flash#low", config, now: NOW }

  test("blocks a fresh fully exhausted binding window with model, window, reset and next step", () => {
    const go = subscription("go", "OpenCode Go", [
      window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 100, remainingPercent: 0, resetAt: RESET }),
      window(), window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET }),
    ])
    const decision = checkDispatchGuard({ ...opts, hub: hubWith([go]) })
    expect(decision.block).toBe(true)
    if (decision.block) {
      expect(decision.model).toBe("opencode-go/deepseek-v4.1-flash#low")
      expect(decision.reason).toContain("OpenCode Go")
      expect(decision.reason).toContain("Monthly")
      expect(decision.reason).toContain("fully exhausted")
      expect(decision.reason).toContain("resets")
      expect(decision.reason).toContain("no automatic switch")
    }
  })

  test("blocks a fresh limited binding window for every mapped provider including ZAI weekly", () => {
    const limited = checkDispatchGuard({
      modelRef: "opencode-go/deepseek-v4.1-flash#low",
      config, now: NOW,
      hub: hubWith([subscription("go", "OpenCode Go", [
        window({ limited: true }),
        window({ id: "weekly", label: "Weekly", resetAt: RESET }),
        window({ id: "monthly", label: "Monthly", kind: "other", resetAt: RESET }),
      ])]),
    })
    expect(limited.block).toBe(true)
    if (limited.block) expect(limited.reason).toContain("limited")

    const zai = subscription("zai", "Z.AI Coding Plan", [
      window({ usedPercent: 50, remainingPercent: 50 }),
      window({ id: "weekly", label: "Weekly", usedPercent: 100, remainingPercent: 0, resetAt: RESET }),
      window({ id: "monthly", label: "Monthly", kind: "other", displayOnly: true, usedPercent: 0, remainingPercent: 100, resetAt: RESET }),
    ])
    const zaiDecision = checkDispatchGuard({ modelRef: "zai-coding-plan/glm-5.4#high", config, now: NOW, hub: hubWith([zai]) })
    expect(zaiDecision.block).toBe(true)
    if (zaiDecision.block) expect(zaiDecision.reason.toLowerCase()).toContain("weekly window is fully exhausted")
  })

  test("never blocks pace-only warnings, unknown, stale, incomplete, unavailable or unknown-model readings", () => {
    // 93% used with ahead-of-pace projection and effective capacity is advisory only.
    const pace = subscription("go", "OpenCode Go", [
      window({ usedPercent: 93, remainingPercent: 7 }),
      window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET }),
      window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 0, remainingPercent: 100, resetAt: RESET }),
    ])
    expect(checkDispatchGuard({ ...opts, hub: hubWith([pace]) }).block).toBe(false)

    const stale = healthy("go", "OpenCode Go", true)
    stale.stale = true
    stale.windows[0] = { ...stale.windows[0], remainingPercent: 0, limited: true }
    expect(checkDispatchGuard({ ...opts, hub: hubWith([stale]) }).block).toBe(false)

    const incomplete = subscription("go", "OpenCode Go", [
      window({ remainingPercent: 0, limited: true }),
      window({ id: "weekly", label: "Weekly", remainingPercent: 0, limited: true, resetAt: RESET }),
    ])
    expect(checkDispatchGuard({ ...opts, hub: hubWith([incomplete]) }).block).toBe(false)

    const unavailable = subscription("go", "OpenCode Go", [], { status: "unavailable", error: "down" })
    expect(checkDispatchGuard({ ...opts, hub: hubWith([unavailable]) }).block).toBe(false)

    expect(checkDispatchGuard({ ...opts, hub: hubWith([]) }).block).toBe(false)
    expect(checkDispatchGuard({ modelRef: "weird/model#low", config, now: NOW, hub: hubWith([healthy("go", "OpenCode Go", true)]) }).block).toBe(false)
  })

  test("ignores display-only windows, expired reset readings and policy-excluded subscriptions", () => {
    const zaiDisplayOnly = subscription("zai", "Z.AI Coding Plan", [
      window(),
      window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET }),
      window({ id: "monthly", label: "Monthly", kind: "other", displayOnly: true, usedPercent: 100, remainingPercent: 0, resetAt: RESET }),
      window({ id: "mcp", label: "MCP", kind: "mcp", usedPercent: 100, remainingPercent: 0, resetAt: RESET }),
    ])
    expect(checkDispatchGuard({ modelRef: "zai-coding-plan/glm-5.4#high", config, now: NOW, hub: hubWith([zaiDisplayOnly]) }).block).toBe(false)

    const expired = subscription("go", "OpenCode Go", [
      window({ usedPercent: 100, remainingPercent: 0, resetAt: NOW - 1 }),
      window({ id: "weekly", label: "Weekly", usedPercent: 20, remainingPercent: 80, resetAt: RESET }),
      window({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 0, remainingPercent: 100, resetAt: RESET }),
    ])
    expect(checkDispatchGuard({ ...opts, hub: hubWith([expired]) }).block).toBe(false)

    const exhaustedZai = subscription("zai", "Z.AI Coding Plan", [
      window({ usedPercent: 100, remainingPercent: 0 }),
      window({ id: "weekly", label: "Weekly", usedPercent: 100, remainingPercent: 0, resetAt: RESET }),
    ])
    expect(checkDispatchGuard({
      modelRef: "zai-coding-plan/glm-5.4#high", config, now: NOW, hub: hubWith([exhaustedZai]),
      policy: { subscription: () => ({ allowed: false, reason: "excluded by policy" }) },
    }).block).toBe(false)
  })
})

describe("plugin execute.before integration (fake fetch, fake clock)", () => {
  const root = mkdtempSync(join(tmpdir(), "zai-dispatch-guard-"))
  const stateRoot = join(root, "state")
  const work = join(root, "work")
  const REAL_FETCH = globalThis.fetch
  const REAL_NOW = Date.now
  let cleanup: (() => Promise<void> | void) | undefined
  let hook: ((event: any) => Promise<void>) | undefined
  let disposed = 0
  const tools = new Map<string, any>()
  let registered = 0

  beforeAll(async () => {
    mkdirSync(join(stateRoot, "opencode"), { recursive: true })
    mkdirSync(work, { recursive: true })
    writeFileSync(join(stateRoot, "opencode", "service.json"), JSON.stringify({ url: "http://fake-opencode.local:49374", password: "pw" }))
    process.env.XDG_STATE_HOME = stateRoot
    Date.now = () => NOW
    globalThis.fetch = (async (input: any) => {
      const url = String(typeof input === "string" ? input : input.url)
      if (url.includes("api.z.ai")) {
        // Z.AI weekly exhausted, 5h healthy.
        return new Response(JSON.stringify({
          code: 200, success: true,
          data: { level: "max", limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 20, nextResetTime: NOW + 3_600_000 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 100, nextResetTime: NOW + 3 * 86_400_000 },
          ] },
        }), { status: 200 })
      }
      if (url.includes("usage/limits")) {
        return new Response(JSON.stringify({ data: {
          workspace: { id: "wrk", name: "Default" },
          go: {
            rolling: { percent: 10, limited: false, resetsAt: NOW + 3_600_000 },
            weekly: { percent: 20, limited: false, resetsAt: NOW + 3 * 86_400_000 },
            monthly: { percent: 30, limited: false, resetsAt: NOW + 12 * 86_400_000 },
          },
          budgets: [],
        } }), { status: 200 })
      }
      throw new Error("unexpected fetch: " + url)
    }) as typeof fetch

    const enc = new TextEncoder()
    const gptSpawn = () => ({
      stdin: { write: () => 0 },
      stdout: (async function* () {
        const lines = [
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ordinaryUsageAllowed: true, rateLimitsByLimitId: { codex: {
            limitId: "codex",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor(NOW / 1000) + 3600 },
            secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 },
          } } } }),
        ]
        for (const line of lines) yield enc.encode(line + "\n")
        await new Promise(() => {})
      })(),
      kill: () => {},
      exited: new Promise(() => {}),
    })

    const parent = { id: "root", agent: "build", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" }, location: { directory: work } }
    const zaiChild = { id: "child-zai", parentID: "root", agent: "explore", model: { providerID: "zai-coding-plan", id: "glm-5.3-flash", variant: "low" } }
    const healthyChild = { id: "child-go", parentID: "root", agent: "general", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" } }
    const agents = [
      { id: "explore", mode: "subagent", model: { providerID: "zai-coding-plan", id: "glm-5.3-flash", variant: "low" } },
      { id: "general", mode: "subagent", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" } },
      { id: "inherit", mode: "subagent" },
    ]
    const ctx: any = {
      location: { directory: work },
      options: {
        apiKey: "test-key", minIntervalMs: 0, hubMinIntervalMs: 0, timeoutMs: 1_000,
        warnEnabled: false, refreshAfterTurn: false, warnPeriodicMs: 0, gptSpawn,
      },
      agent: { list: async () => ({ decision: "unused", location: {}, data: agents }) },
      event: { subscribe: () => (async function* () { await new Promise(() => {}) })() },
      rpc: { register: async () => ({ events: { emit: async () => {} } }) },
      tool: {
        transform: async (fn: any) => { fn({ add: (spec: any) => tools.set(spec.name, spec.execute) }) },
        hook: async (name: string, callback: any) => {
          expect(name).toBe("execute.before")
          registered++
          hook = callback
          return { dispose: async () => { disposed++ } }
        },
      },
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      session: {
        get: async ({ sessionID }: any) => sessionID === "root" ? parent : sessionID === "child-zai" ? zaiChild : sessionID === "child-go" ? healthyChild : undefined,
        list: async () => ({ data: [] }),
      },
      provider: { get: async () => ({ data: { settings: {} } }) },
      model: { list: async () => ({ data: [] }) },
    }
    cleanup = (await plugin.setup(ctx)) as any
  })

  afterAll(async () => {
    await cleanup?.()
    delete process.env.XDG_STATE_HOME
    Date.now = REAL_NOW
    globalThis.fetch = REAL_FETCH
    rmSync(root, { recursive: true, force: true })
  })

  const event = (overrides: Record<string, unknown> = {}) => ({
    tool: "subagent", sessionID: "root", agent: "build", id: "tool_1", messageID: "msg_1",
    codemode: false, input: { agent: "explore", prompt: "x", description: "x" },
    ...overrides,
  })

  test("registers one execute.before hook and dispatches healthy or explicit eligible models", async () => {
    expect(registered).toBe(1)
    expect(hook).toBeDefined()
    // Agent default is Z.AI whose weekly window is exhausted -> blocked.
    const blockedMessages: string[] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await hook!(event())
      } catch (error) {
        blockedMessages.push(error instanceof Error ? error.message : String(error))
      }
    }
    expect(blockedMessages).toHaveLength(3)
    for (const message of blockedMessages) {
      expect(message).toContain("Subagent dispatch blocked")
      expect(message).toContain("Z.AI Coding Plan")
      expect(message).toContain("Weekly window is fully exhausted")
      expect(message).toContain("no automatic switch")
    }
    // Healthy Go default, explicit healthy override, healthy parent inheritance all pass.
    await expect(hook!(event({ input: { agent: "general", prompt: "x" } }))).resolves.toBeUndefined()
    await expect(hook!(event({ input: { agent: "explore", prompt: "x", model: "opencode-go/hy4-flash#high" } }))).resolves.toBeUndefined()
    await expect(hook!(event({ input: { agent: "inherit", prompt: "x" } }))).resolves.toBeUndefined()
    // Continuation resolves the existing child model; exhausted child blocks, healthy child passes.
    await expect(hook!(event({ input: { agent: "explore", prompt: "continue", sessionID: "child-zai" } }))).rejects.toThrow(/subagent dispatch blocked/i)
    await expect(hook!(event({ input: { agent: "general", prompt: "continue", sessionID: "child-go" } }))).resolves.toBeUndefined()
    // Other tools and Code Mode execute are untouched.
    await expect(hook!(event({ tool: "read", input: { path: "x" } }))).resolves.toBeUndefined()
    await expect(hook!(event({ tool: "execute", codemode: true, input: { code: "agent('explore')" } }))).resolves.toBeUndefined()
  })

  test("dispatchGuard:false disables registration", async () => {
    // Existing hook remains disposed through cleanup; a fresh setup with dispatchGuard:false adds none.
    const root2 = mkdtempSync(join(tmpdir(), "zai-dispatch-guard-off-"))
    try {
      let offHook = 0
      const ctx: any = {
        location: { directory: root2 },
        options: { apiKey: "test-key", warnEnabled: false, refreshAfterTurn: false, warnPeriodicMs: 0, dispatchGuard: false, gptSpawn: () => { throw new Error("no") } },
        agent: {},
        event: { subscribe: () => (async function* () { await new Promise(() => {}) })() },
        rpc: { register: async () => ({ events: { emit: async () => {} } }) },
        tool: {
          transform: async (fn: any) => { fn({ add: () => {} }) },
          hook: async () => { offHook++; return { dispose: async () => {} } },
        },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        session: { get: async () => undefined, list: async () => ({ data: [] }) },
        provider: { get: async () => ({ data: { settings: {} } }) },
        model: { list: async () => ({ data: [] }) },
      }
      const offCleanup = await plugin.setup(ctx)
      expect(offHook).toBe(0)
      await (offCleanup as any)?.()
    } finally {
      rmSync(root2, { recursive: true, force: true })
    }
  })
})
