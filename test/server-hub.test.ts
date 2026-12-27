import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import plugin from "../index.js"
import { headroomOf } from "../hub.js"
import type { HubSnapshot } from "../rpc.js"

const STATE_ROOT = "/tmp/opencode/hub-fake-state"
const REAL_DATE_NOW = Date.now
const REAL_FETCH = globalThis.fetch
const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)

type ResponseSpec = { status?: number; retryAfter?: string; body?: unknown }
const zaiOK = {
  code: 200,
  success: true,
  data: {
    level: "max",
    limits: [
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 2, nextResetTime: NOW + 4 * 3_600_000 },
      { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 10, nextResetTime: NOW + 3 * 86_400_000 },
    ],
  },
}
const limitsOK = {
  data: {
    workspace: { id: "wrk_test", name: "Default", usageURL: "https://opencode.ai/console/wrk_test" },
    go: {
      rolling: { percent: 8, limited: false, resetsAt: NOW + 4 * 3_600_000 },
      weekly: { percent: 70, limited: false, resetsAt: NOW + 3 * 86_400_000 },
      monthly: { percent: 89, limited: false, resetsAt: NOW + 12 * 86_400_000 },
    },
    budgets: [],
  },
}

let clock = NOW
let zai: ResponseSpec = { body: zaiOK }
let limits: ResponseSpec = { body: limitsOK }
let gptResult: any = {
  ordinaryUsageAllowed: true,
  rateLimitsByLimitId: {
    codex: {
      limitId: "codex",
      primary: { usedPercent: 49, windowDurationMins: 300, resetsAt: Math.floor(NOW / 1000) + 3600 },
      secondary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 },
    },
  },
}
const attempts = { zai: 0, limits: 0, gpt: 0 }
const syntheticCalls: Array<{ sessionID: string; messageID: string; text: string; metadata: Record<string, unknown> }> = []
const activeSessions = [{ id: "ses_active", location: { directory: "/home/mast" }, time: { updated: NOW, busy: NOW } }]
function gptSpawn(): any {
  attempts.gpt++
  const enc = new TextEncoder()
  const payload = gptResult === null
    ? { jsonrpc: "2.0", id: 2, error: { code: -32000, message: "unauthorized" } }
    : { jsonrpc: "2.0", id: 2, result: gptResult }
  const lines = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { codexHome: "/ignored" } }),
    JSON.stringify(payload),
  ]
  return {
    stdin: { write: () => 0 },
    stdout: (async function* () { for (const line of lines) yield enc.encode(line + "\n"); await new Promise(() => {}) })(),
    kill: () => {},
    exited: new Promise(() => {}),
  }
}

function makeResponse(spec: ResponseSpec): Response {
  const status = spec.status ?? 200
  const headers = new Headers()
  if (spec.retryAfter) headers.set("retry-after", spec.retryAfter)
  return new Response(JSON.stringify(spec.body ?? {}), { status, headers })
}

const sharedStorage = new Map<string, unknown>()
let rpc: Record<string, (input?: unknown) => Promise<any>>
let tools: Map<string, (input?: unknown) => Promise<any>>
let cleanup: (() => void | Promise<void>) | undefined

beforeAll(async () => {
  mkdirSync(`${STATE_ROOT}/opencode`, { recursive: true })
  writeFileSync(`${STATE_ROOT}/opencode/service.json`, JSON.stringify({ url: "http://fake-opencode.local:49374", password: "pw" }))
  process.env.XDG_STATE_HOME = STATE_ROOT
  Date.now = () => clock
  globalThis.fetch = (async (input: any) => {
    const url = String(typeof input === "string" ? input : input.url)
    if (url.includes("api.z.ai")) {
      attempts.zai++
      return makeResponse(zai)
    }
    if (url.includes("usage/limits")) {
      attempts.limits++
      return makeResponse(limits)
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch

  rpc = {}
  tools = new Map()
  const ctx: any = {
    location: { directory: "/home/mast" },
    options: {
      minIntervalMs: 60_000,
      hubMinIntervalMs: 60_000,
      timeoutMs: 2_000,
      warnEnabled: false,
      refreshAfterTurn: false,
      // Test-only dummy key so D3 key resolution does not depend on a local credential store.
      apiKey: "test-key",
      warnPeriodicMs: 0,
      gptSpawn,
    },
    event: {
      subscribe: () => (async function* () {
        await new Promise(() => {})
      })(),
    },
    rpc: {
      register: async (_def: unknown, methods: Record<string, any>) => {
        rpc = methods
        return { events: { emit: async () => {} } }
      },
    },
    tool: {
      transform: async (fn: (editor: any) => void) => {
        fn({ add: (spec: any) => tools.set(spec.name, spec.execute) })
      },
    },
    storage: {
      get: async (key: string) => sharedStorage.get(key),
      set: async (key: string, value: unknown) => { sharedStorage.set(key, value) },
      remove: async (key: string) => { sharedStorage.delete(key) },
    },
    session: {
      list: async () => ({ data: activeSessions.map((s) => ({ ...s, time: { updated: clock, busy: clock } })) }),
      get: async () => undefined,
      synthetic: async (input: any) => { syntheticCalls.push({ sessionID: input.sessionID, messageID: input.id, text: input.text, metadata: input.metadata }); return {} },
    },
    provider: { get: async () => ({ data: { settings: {} } }) },
    model: { list: async () => ({ data: [] }) },
  }
  cleanup = (await plugin.setup(ctx)) as (() => void | Promise<void>) | undefined
})

afterAll(async () => {
  await cleanup?.()
  delete process.env.XDG_STATE_HOME
  Date.now = REAL_DATE_NOW
  globalThis.fetch = REAL_FETCH
})

describe("actual request path: fake fetch + fake clock", () => {
  test("success populates ZAI/Go, explicit GPT unavailability and history", async () => {
    const zai0 = attempts.zai
    const limits0 = attempts.limits
    const hub = (await rpc.getHub({ force: true })) as HubSnapshot
    expect(attempts.zai).toBe(zai0 + 1)
    expect(attempts.limits).toBe(limits0 + 1)
    expect(attempts.gpt).toBeGreaterThan(0)
    expect(hub.subscriptions.map((s) => s.id)).toEqual(["zai", "go", "gpt", "gemini", "claude"])
    const zai = hub.subscriptions[0]
    const go = hub.subscriptions[1]
    const gpt = hub.subscriptions[2]
    expect(zai.windows.map((w) => w.id)).toEqual(["5h", "weekly"])
    expect(go.windows.map((w) => w.id)).toEqual(["5h", "weekly", "monthly"])
    expect(go.windows.find((w) => w.id === "monthly")?.usedPercent).toBe(89)
    expect(gpt.status).toBe("ok")
    expect(gpt.fetchedAt).toBeGreaterThan(0)
    expect(gpt.windows.map((w) => w.id)).toEqual(["5h", "weekly"])
    expect(gpt.windows[0].usedPercent).toBe(49)
    expect(gpt.windows[1].usedPercent).toBe(23)
    expect(gpt.source).toContain("codex app-server")
    expect(gpt.error).toBeUndefined()

    const text = await tools.get("usage_snapshot")!({ force: true })
    expect(text.content).toContain("sustainable")
    expect(text.content).toContain("ChatGPT / Codex: reading just now")
    expect(text.content).toContain("  5h: 49% used / 51% left")
    expect(text.content).toContain("  Weekly: 23% used / 77% left")
    const legacy = (await tools.get("zai_usage")!({ force: true })) as { content: string }
    expect(legacy.content).toContain("Z.AI Coding Plan")
  })

  test("failure preserves last good windows with old fetchedAt and records no stale history", async () => {
    const before = (await rpc.getHub({ force: false })) as HubSnapshot
    const beforeText = await tools.get("usage_snapshot")!({ format: "json" })
    const historyBefore = (JSON.parse(beforeText.content) as HubSnapshot).subscriptions[0].windows[0].recentRatePerHour
    const zai0 = attempts.zai
    const limits0 = attempts.limits

    zai = { status: 429, retryAfter: "45" }
    limits = { status: 503, retryAfter: "120" }
    const during = (await rpc.getHub({ force: true })) as HubSnapshot
    expect(attempts.zai).toBe(zai0 + 1)
    expect(attempts.limits).toBe(limits0 + 1)
    for (const id of ["zai", "go"]) {
      const now = during.subscriptions.find((s) => s.id === id)!
      const prev = before.subscriptions.find((s) => s.id === id)!
      expect(now.stale).toBe(true)
      expect(now.fetchedAt).toBe(prev.fetchedAt)
      expect(now.windows.length).toBe(prev.windows.length)
      expect(now.windows[0].usedPercent).toBe(prev.windows[0].usedPercent)
    }
    const duringJson = JSON.parse((await tools.get("usage_snapshot")!({ format: "json" })).content) as HubSnapshot
    expect(duringJson.subscriptions[0].windows[0].recentRatePerHour).toBe(historyBefore)
    const legacy = (await tools.get("zai_usage")!({ force: true })) as any
    expect(legacy.metadata.stale).toBe(true)
    expect(legacy.metadata.fetchedAt).toBe(before.subscriptions[0].fetchedAt)
  })

  test("forced calls in cooldown do not fetch or inflate cached errors", async () => {
    const zaiBefore = attempts.zai
    const limitsBefore = attempts.limits
    const first = (await rpc.getHub({ force: true })) as HubSnapshot
    const second = (await rpc.getHub({ force: true })) as HubSnapshot
    await tools.get("zai_usage")!({ force: true })
    expect(attempts.zai).toBe(zaiBefore)
    expect(attempts.limits).toBe(limitsBefore)
    expect(first.subscriptions[0].stale).toBe(true)
    expect(second.subscriptions[0].stale).toBe(true)
  })

  test("Retry-After expiry retries and resets backoff on success", async () => {
    const zai0 = attempts.zai
    const limits0 = attempts.limits
    zai = { body: zaiOK }
    clock += 46_000 // past ZAI Retry-After 45s, before limits 120s
    const partial = (await rpc.getHub({ force: true })) as HubSnapshot
    expect(attempts.zai).toBe(zai0 + 1)
    expect(attempts.limits).toBe(limits0)
    expect(partial.subscriptions[0].stale).toBe(false)
    expect(partial.subscriptions[1].stale).toBe(true)

    limits = { body: limitsOK }
    clock += 80_000 // past limits Retry-After 120s total
    const recovered = (await rpc.getHub({ force: true })) as HubSnapshot
    expect(attempts.limits).toBe(limits0 + 1)
    expect(recovered.subscriptions[1].stale).toBe(false)
    expect(recovered.subscriptions.find((s) => s.id === "gemini")!.fetchedAt).toBe(0)
  })

  test("nonfinite meter.percent is incomplete, never 0% healthy", async () => {
    limits = {
      body: {
        data: {
          ...limitsOK.data,
          go: {
            rolling: { percent: null, limited: false, resetsAt: NOW + 4 * 3_600_000 },
            weekly: { percent: 70, limited: false, resetsAt: NOW + 3 * 86_400_000 },
            monthly: { percent: 89, limited: false, resetsAt: NOW + 12 * 86_400_000 },
          },
        },
      },
    }
    const hub = (await rpc.getHub({ force: true })) as HubSnapshot
    const go = hub.subscriptions.find((s) => s.id === "go")!
    // Last good Go reading is kept stale (never healthy) rather than showing a fabricated 0%.
    expect(go.status === "ok" ? go.stale : true).toBe(true)
    expect(headroomOf(go)).toBeNull()
    expect(go.windows.some((w) => w.usedPercent === 0)).toBe(false)
  })

  test("fixed weekly window never chains recent rate across resetAt changes even when rising", async () => {
    const firstWeekly = { ...zaiOK.data.limits[1], percentage: 10, nextResetTime: NOW + 3 * 86_400_000 }
    zai = { body: { ...zaiOK, data: { ...zaiOK.data, limits: [zaiOK.data.limits[0], firstWeekly] } } }
    clock += 10 * 60_000
    const before = (await rpc.getHub({ force: true })) as HubSnapshot
    const changedReset = { ...firstWeekly, percentage: 15, nextResetTime: NOW + 4 * 86_400_000 }
    zai = { body: { ...zaiOK, data: { ...zaiOK.data, limits: [zaiOK.data.limits[0], changedReset] } } }
    clock += 10 * 60_000
    const after = (await rpc.getHub({ force: true })) as HubSnapshot
    expect(before.subscriptions[0].windows[1].recentRatePerHour).toBeNull()
    expect(after.subscriptions[0].windows[1].recentRatePerHour).toBeNull()
    expect(after.subscriptions[0].windows[1].rateNote).toContain("fixed window rates do not cross resets")
  })

  test("GPT is independent of Go and has its own exponential backoff (not permanent)", async () => {
    // Clear any Go backoff left by the invalid-payload test first.
    limits = { body: limitsOK }
    clock += 300_000
    await rpc.getHub({ force: true })
    const gpt0 = attempts.gpt
    const limits0 = attempts.limits
    limits = { status: 503, retryAfter: "10" }
    const goBroken = (await rpc.getHub({ force: true })) as HubSnapshot
    const gpt = goBroken.subscriptions.find((s) => s.id === "gpt")!
    expect(attempts.limits).toBe(limits0 + 1)
    expect(attempts.gpt).toBe(gpt0 + 1)
    expect(gpt.status).toBe("ok")
    expect(gpt.stale).toBe(false)
    expect(goBroken.subscriptions.find((s) => s.id === "go")!.stale).toBe(true)

    // GPT failure enters its own 30s backoff; forced calls in cooldown do not retry.
    gptResult = null
    const failed = (await rpc.getHub({ force: true })) as HubSnapshot
    const gpt1 = attempts.gpt
    expect(failed.subscriptions.find((s) => s.id === "gpt")!.stale).toBe(true)
    await rpc.getHub({ force: true })
    expect(attempts.gpt).toBe(gpt1)

    clock += 31_000
    gptResult = {
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 52, windowDurationMins: 300, resetsAt: Math.floor(clock / 1000) + 3600 },
          secondary: null, // single-window response is honest, no fabricated weekly
        },
      },
    }
    const partial = (await rpc.getHub({ force: true })) as HubSnapshot
    const recoveredGpt = partial.subscriptions.find((s) => s.id === "gpt")!
    expect(attempts.gpt).toBe(gpt1 + 1)
    expect(recoveredGpt.stale).toBe(false)
    expect(recoveredGpt.windows.map((w) => w.id)).toEqual(["5h"])
    expect(partial.subscriptions.find((s) => s.id === "go")!.stale).toBe(true) // Go still in its 10s? expired -> retried
  })
  test("GPT blocked permission keeps limited windows fresh; null permission is unavailable; weekly-only is partial", async () => {
    limits = { body: limitsOK }
    const resetSecs = Math.floor(clock / 1000)
    const codexResult = (ordinaryUsageAllowed: boolean | null, primary: unknown, secondary: unknown, planType?: string) => ({
      ordinaryUsageAllowed,
      rateLimitsByLimitId: { codex: { limitId: "codex", ...(planType ? { planType } : {}), primary, secondary } },
    })
    const both = () => ({
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetSecs + 3600 },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: resetSecs + 604800 },
    })
    gptResult = codexResult(false, both().primary, both().secondary)
    const gpt0 = attempts.gpt
    const limited = (await rpc.getHub({ force: true })) as HubSnapshot
    expect(attempts.gpt).toBe(gpt0 + 1)
    const limitedGpt = limited.subscriptions.find((s) => s.id === "gpt")!
    expect(limitedGpt.status).toBe("ok")
    expect(limitedGpt.stale).toBe(false)
    expect(limitedGpt.windows.map((w) => w.id)).toEqual(["5h", "weekly"])
    expect(limitedGpt.windows.every((w) => w.limited)).toBe(true)
    expect(limitedGpt.error).toBeUndefined()
    expect(headroomOf(limitedGpt)).toBe(0)

    // Explicit null permission is unavailable, not healthy; last good stays only as stale.
    gptResult = codexResult(null, both().primary, both().secondary)
    const gpt1 = attempts.gpt
    const unknown = (await rpc.getHub({ force: true })) as HubSnapshot
    expect(attempts.gpt).toBe(gpt1 + 1)
    const staleGpt = unknown.subscriptions.find((s) => s.id === "gpt")!
    expect(staleGpt.stale).toBe(true)
    expect(staleGpt.error).toContain("ordinary usage")
    expect(headroomOf(staleGpt)).toBeNull()

    // Live 0.180 recovery: weekly in primary, secondary null; never invent a 5h window.
    gptResult = codexResult(true, { usedPercent: 0, windowDurationMins: 10080, resetsAt: resetSecs + 604800 }, null)
    clock += 31_000
    const recovered = (await rpc.getHub({ force: true })) as HubSnapshot
    const weeklyOnly = recovered.subscriptions.find((s) => s.id === "gpt")!
    expect(weeklyOnly.status).toBe("ok")
    expect(weeklyOnly.stale).toBe(false)
    expect(weeklyOnly.windows.map((w) => w.id)).toEqual(["weekly"])
    expect(weeklyOnly.windows.some((w) => w.id === "5h")).toBe(false)
    expect(weeklyOnly.windowApplicability?.notReported).toEqual(["5h"])
    expect(headroomOf(weeklyOnly)).toBeNull()
  })
  test("Pro Lite reports the weekly quota and explains the omitted five-hour window", async () => {
    limits = { body: limitsOK }
    const resetSecs = Math.floor(clock / 1000)
    const weekly = (usedPercent: number) => ({
      usedPercent,
      windowDurationMins: 10080,
      resetsAt: resetSecs + 604800,
    })
    gptResult = {
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: { codex: { limitId: "codex", planType: "prolite", primary: weekly(1), secondary: null } },
    }
    const hub = (await rpc.getHub({ force: true })) as HubSnapshot
    const gpt = hub.subscriptions.find((s) => s.id === "gpt")!
    expect(gpt.status).toBe("ok")
    expect(gpt.windows.map((w) => w.id)).toEqual(["weekly"])
    expect(gpt.windowApplicability).toEqual({
      planType: "prolite",
      notApplicable: [],
      notReported: ["5h"],
      basis: expect.stringContaining("5h is not reported, not confirmed non-applicable"),
    })
    expect(headroomOf(gpt)).toBeNull()

    const text = (await tools.get("usage_snapshot")!({ force: true })) as { content: string }
    expect(text.content).toContain("Window applicability: incomplete (5h not reported, not confirmed non-applicable)")
    expect(text.content).toContain("Some weekly-only ChatGPT/Codex plans, such as some Pro quotas, may have no 5h limit")
    expect(text.content).toContain("headroom unknown")
    expect(text.content).not.toMatch(/5h:\s*0%/)

    const json = JSON.parse((await tools.get("usage_snapshot")!({ format: "json", force: true })).content) as HubSnapshot
    const jsonGpt = json.subscriptions.find((s) => s.id === "gpt")!
    expect(jsonGpt.windowApplicability).toEqual(gpt.windowApplicability)

    // Keep reported limited and exhausted weekly values visible even when health is incomplete.
    gptResult = {
      ordinaryUsageAllowed: false,
      rateLimitsByLimitId: { codex: { limitId: "codex", planType: "prolite", primary: weekly(1), secondary: null } },
    }
    const limited = (await rpc.getHub({ force: true })) as HubSnapshot
    const limitedGpt = limited.subscriptions.find((s) => s.id === "gpt")!
    expect(limitedGpt.windows[0].limited).toBe(true)
    expect(headroomOf(limitedGpt)).toBeNull()

    gptResult = {
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: { codex: { limitId: "codex", planType: "prolite", primary: weekly(100), secondary: null } },
    }
    const exhausted = (await rpc.getHub({ force: true })) as HubSnapshot
    const exhaustedGpt = exhausted.subscriptions.find((s) => s.id === "gpt")!
    expect(exhaustedGpt.windows[0].remainingPercent).toBe(0)
    expect(headroomOf(exhaustedGpt)).toBeNull()

    // Restore a normal reading for later tests.
    gptResult = {
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          planType: "plus",
          primary: { usedPercent: 49, windowDurationMins: 300, resetsAt: resetSecs + 3600 },
          secondary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: resetSecs + 604800 },
        },
      },
    }
  })
  test("legacy fixed-percentage warnings are off; ahead-of-pace notices dedup per session/provider/window/cycle", async () => {
    const simulated = await rpc.simulate({ usedPercent: 97 })
    expect(simulated.warned).toEqual([])
    expect(simulated.held).toEqual([])
    expect(simulated.actions).toEqual([])

    const before = syntheticCalls.length
    // Ahead of pace: 40% used with 20% elapsed on the 5h window.
    zai = {
      body: {
        ...zaiOK,
        data: {
          ...zaiOK.data,
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 40, nextResetTime: NOW + 4 * 3_600_000 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 10, nextResetTime: NOW + 3 * 86_400_000 },
          ],
        },
      },
    }
    await rpc.getHub({ force: true })
    await Bun.sleep(10)
    const first = syntheticCalls.slice(before)
    expect(first.length).toBeGreaterThan(0)
    expect(first.every((c) => c.sessionID === "ses_active" && c.metadata.kind === "pace-warning")).toBe(true)
    expect(first.some((c) => c.metadata.provider === "zai" && c.metadata.window === "5h")).toBe(true)
    expect(first[0].text).toContain("advisory")
    expect(first[0].text).not.toMatch(/ZAI primary|Go spare|reserve|downgrade/)

    // Repeated fetch in the same cycle does not repeat the notice.
    await rpc.getHub({ force: true })
    await Bun.sleep(10)
    expect(syntheticCalls.length).toBe(before + first.length)

    // A new reset cycle allows a new notice.
    zai = {
      body: {
        ...zaiOK,
        data: {
          ...zaiOK.data,
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 40, nextResetTime: NOW + 9 * 3_600_000 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 10, nextResetTime: NOW + 3 * 86_400_000 },
          ],
        },
      },
    }
    await rpc.getHub({ force: true })
    await Bun.sleep(10)
    expect(syntheticCalls.length).toBeGreaterThan(before + first.length)
  })
  test("identical Codex Weekly notice does not recur on reset-second drift, races or plugin reload", async () => {
    const baseReset = Math.floor(clock / 1000) + 10 * 86_400
    const weeklyAhead = (usedPercent: number, resetSeconds: number) => ({
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor(clock / 1000) + 3600 },
          secondary: { usedPercent, windowDurationMins: 10080, resetsAt: resetSeconds },
        },
      },
    })
    const before = syntheticCalls.length
    gptResult = weeklyAhead(26, baseReset)
    await rpc.getHub({ force: true })
    await Bun.sleep(10)
    const first = syntheticCalls.slice(before).filter((c) => c.metadata.provider === "gpt")
    expect(first.length).toBe(1)
    expect(first[0].text).toContain("26% used")

    // Reset seconds drift :28 -> :29 plus concurrent forced requests.
    gptResult = weeklyAhead(26, baseReset + 1)
    await Promise.all([rpc.getHub({ force: true }), rpc.getHub({ force: true })])
    await Bun.sleep(10)
    expect(syntheticCalls.slice(before).filter((c) => c.metadata.provider === "gpt")).toHaveLength(1)

    // Plugin reload sharing persisted storage: dedup survives.
    let reloadRpc: Record<string, (input?: unknown) => Promise<any>> = {}
    const reloadCtx: any = {
      location: { directory: "/home/mast" },
      options: { minIntervalMs: 60_000, hubMinIntervalMs: 60_000, timeoutMs: 2_000, warnEnabled: false, refreshAfterTurn: false, warnPeriodicMs: 0, gptSpawn, apiKey: "test-key" },
      event: { subscribe: () => (async function* () { await new Promise(() => {}) })() },
      rpc: { register: async (_d: unknown, methods: Record<string, any>) => { reloadRpc = methods; return { events: { emit: async () => {} } } } },
      tool: { transform: async () => {} },
      storage: {
        get: async (key: string) => sharedStorage.get(key),
        set: async (key: string, value: unknown) => { sharedStorage.set(key, value) },
        remove: async (key: string) => { sharedStorage.delete(key) },
      },
      session: {
        list: async () => ({ data: activeSessions.map((s) => ({ ...s, time: { updated: clock, busy: clock } })) }),
        get: async () => undefined,
        synthetic: async (input: any) => { syntheticCalls.push({ sessionID: input.sessionID, messageID: input.id, text: input.text, metadata: input.metadata }); return {} },
      },
      provider: { get: async () => ({ data: { settings: {} } }) },
      model: { list: async () => ({ data: [] }) },
    }
    const reloadCleanup = (await plugin.setup(reloadCtx)) as (() => void | Promise<void>) | undefined
    try {
      await reloadRpc.getHub({ force: true })
      await Bun.sleep(10)
      expect(syntheticCalls.slice(before).filter((c) => c.metadata.provider === "gpt")).toHaveLength(1)

      // Genuine new weekly cycle (reset +7d) with ahead-of-pace usage warns again.
      gptResult = weeklyAhead(26, baseReset + 7 * 86_400)
      await reloadRpc.getHub({ force: true })
      await Bun.sleep(10)
      const afterReset = syntheticCalls.slice(before).filter((c) => c.metadata.provider === "gpt")
      expect(afterReset.length).toBe(2)
      expect(afterReset[1].text).toContain("26% used")
    } finally {
      await reloadCleanup?.()
    }
  })})