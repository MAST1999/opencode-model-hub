import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import plugin from "../index.js"
import { decorateSubscription, unavailableSubscription, type HubSnapshot } from "../hub.js"
import { hubCards, hubPillText, unavailableLines } from "../hubFormat.js"
import type { UsageWindow } from "../rpc.js"
import {
  catalogFromModelList,
  healthOfSubscription,
  loadRoutingConfigForDirectory,
  modelCatalogText,
  parseJSONC,
  parseRestrictions,
  recommend,
  validateRoutingConfig,
  type CatalogModel,
  type RoutingConfig,
} from "../routing.js"
import {
  buildOpenCodePolicy,
  createEffectivePolicy,
  decideSubscription,
} from "../policy.js"
import {
  CLAUDE_USAGE_MAX_AGE_MS,
  CLAUDE_USAGE_STATE_VERSION,
  claudeReadingFromState,
  claudeUsageStatePath,
  extractClaudeQuota,
  formatClaudeStatusLine,
  readClaudeUsageReading,
  readClaudeUsageState,
  writeClaudeUsageState,
  type ClaudeUsageState,
} from "../claude.js"
import { parseStatusLineBridgeArgs, runStatusLineBridge } from "../claude-statusline.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET_5H = NOW + 3 * 3_600_000
const RESET_WEEKLY = NOW + 4 * 86_400_000
const RESET_5H_S = Math.floor(RESET_5H / 1000)
const RESET_WEEKLY_S = Math.floor(RESET_WEEKLY / 1000)
const cart = fileURLToPath(new URL("../claude-statusline.ts", import.meta.url))

const catalog: CatalogModel[] = [
  { id: "claude-agent/opus", providerID: "claude-agent", modelID: "opus", variants: ["low", "medium", "high", "xhigh", "max"] },
  { id: "openai/gpt-6.3-astra", providerID: "openai", modelID: "gpt-6.3-astra", variants: ["low", "medium", "high"] },
]

const tempRoots: string[] = []
async function tempDir(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `zai-claude-${label}-`))
  tempRoots.push(root)
  return root
}

const originalXdgState = process.env.XDG_STATE_HOME
afterAll(async () => {
  if (originalXdgState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = originalXdgState
  for (const root of tempRoots) await rm(root, { recursive: true, force: true })
})

function claudeState(overrides: Partial<ClaudeUsageState> = {}): ClaudeUsageState {
  return {
    version: CLAUDE_USAGE_STATE_VERSION,
    capturedAt: NOW,
    windows: {
      fiveHour: { usedPercent: 20, resetAt: RESET_5H },
      sevenDay: { usedPercent: 40, resetAt: RESET_WEEKLY },
    },
    ...overrides,
  }
}

function hubWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "5h", label: "5h", kind: "coding", usedPercent: 20, remainingPercent: 80,
    resetAt: RESET_5H, used: null, quota: null, remaining: null, ...overrides,
  }
}

function claudeSub(overrides: Partial<Parameters<typeof decorateSubscription>[0]> = {}) {
  const base = {
    id: "claude", name: "Claude", status: "ok" as const, level: "", source: "test", integration: "test", fetchedAt: NOW, stale: false,
    windows: [
      hubWindow(),
      hubWindow({ id: "weekly", label: "Weekly", usedPercent: 40, remainingPercent: 60, resetAt: RESET_WEEKLY }),
    ],
    ...overrides,
  }
  return decorateSubscription(base, [], NOW)
}

function snapshotWith(...subs: ReturnType<typeof claudeSub>[]): HubSnapshot {
  return { ok: true, subscriptions: subs, fetchedAt: NOW }
}

function claudePolicy(options: { claudeUsage?: boolean; restrictions?: Record<string, unknown>; nativePolicies?: unknown[] } = {}) {
  const native = buildOpenCodePolicy(
    [
      {
        path: "/test/opencode.jsonc",
        policies: (options.nativePolicies ?? []) as any,
        experimentalPolicies: [],
        enabledProviders: undefined,
        disabledProviders: [],
        disabledModels: [],
        agentModels: {},
      },
    ],
    { globalDir: "/home/u/.config/opencode", systemDir: "/etc/opencode" },
  )
  const restrictions = parseRestrictions(options.restrictions ?? { allowProviders: ["claude-agent"] }).restrictions
  return createEffectivePolicy(native, restrictions, { claudeUsage: options.claudeUsage })
}

const claudeRouting = {
  version: 1,
  claudeUsage: true,
  models: {
    "claude-agent/opus#medium": {
      providerSubscriptions: ["claude"],
      quota: "unknown",
      cost: "premium",
      variants: ["low", "medium", "high", "xhigh", "max"],
      strengths: ["review", "quality"],
      effort: "medium",
    },
  },
  groups: {},
  agents: { review: { models: ["claude-agent/opus#medium"], groups: [] } },
  restrictions: { allowProviders: ["claude-agent"] },
}

describe("Claude statusLine extraction and sanitized state", () => {
  test("extracts only five_hour/seven_day quota windows and converts resets_at seconds", () => {
    const extracted = extractClaudeQuota(
      {
        workspace: { current_dir: "/secret/work/path" },
        session_id: "secret-session-id",
        transcript_path: "/secret/transcript.jsonl",
        model: { display_name: "Private Model" },
        prompt: "PRIVATE PROMPT",
        rate_limits: {
          five_hour: { used_percentage: 23.4, resets_at: RESET_5H_S, extra: "drop me" },
          seven_day: { used_percentage: 150, resets_at: RESET_WEEKLY_S },
        },
      },
      NOW,
    )
    expect(extracted).toEqual({
      version: 1,
      capturedAt: NOW,
      windows: {
        fiveHour: { usedPercent: 23.4, resetAt: RESET_5H },
        sevenDay: { usedPercent: 100, resetAt: RESET_WEEKLY },
      },
    })
    expect(JSON.stringify(extracted)).not.toContain("secret")
    expect(JSON.stringify(extracted)).not.toContain("PRIVATE")
    expect(JSON.stringify(extracted)).not.toContain("secret/work")
    expect(formatClaudeStatusLine(extracted)).toBe("Claude 5h 23% used · 7d 100% used")
  })

  test("handles missing, malformed and partial rate_limits safely", () => {
    expect(extractClaudeQuota({}, NOW)).toBeUndefined()
    expect(extractClaudeQuota({ rate_limits: {} }, NOW)).toBeUndefined()
    expect(extractClaudeQuota({ rate_limits: { five_hour: { used_percentage: Number.NaN, resets_at: RESET_5H_S } } }, NOW)).toBeUndefined()
    expect(extractClaudeQuota({ rate_limits: { five_hour: { used_percentage: 5, resets_at: 0 } } }, NOW)).toBeUndefined()
    const partial = extractClaudeQuota({ rate_limits: { five_hour: { used_percentage: 10, resets_at: RESET_5H_S } } }, NOW)
    expect(partial?.windows.fiveHour).toEqual({ usedPercent: 10, resetAt: RESET_5H })
    expect(partial?.windows.sevenDay).toBeUndefined()
    expect(formatClaudeStatusLine(partial)).toBe("Claude 5h 10% used")
    expect(formatClaudeStatusLine(undefined)).toBe("")
  })

  test("writes atomically owner-only state with only quota fields and reads it back", async () => {
    const root = await tempDir("state")
    const path = join(root, "nested", "claude-usage.json")
    await writeClaudeUsageState(claudeState(), path)
    const info = await stat(path)
    expect(info.mode & 0o777).toBe(0o600)
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, any>
    expect(Object.keys(raw).sort()).toEqual(["capturedAt", "version", "windows"])
    expect(Object.keys(raw.windows).sort()).toEqual(["fiveHour", "sevenDay"])
    expect(JSON.stringify(raw)).not.toMatch(/workspace|session|transcript|path|token|secret/i)
    expect(await readClaudeUsageState(path)).toEqual(claudeState())
    await writeFile(path, JSON.stringify({ version: 1, capturedAt: NOW, windows: { fiveHour: { usedPercent: 5, resetAt: RESET_5H } }, extra: "junk" }))
    expect(await readClaudeUsageState(path)).toEqual({
      version: 1,
      capturedAt: NOW,
      windows: { fiveHour: { usedPercent: 5, resetAt: RESET_5H } },
    })
    await writeFile(path, "not json")
    expect(await readClaudeUsageState(path)).toBeUndefined()
  })

  test("applies freshness, partial, reset-past and limited semantics", async () => {
    const fresh = claudeReadingFromState(claudeState(), NOW)
    expect(fresh.ok).toBe(true)
    if (fresh.ok) {
      expect(fresh.windows.map((w) => w.id)).toEqual(["5h", "weekly"])
      expect(fresh.windows[0].remainingPercent).toBe(80)
      expect(fresh.windows[0].limited).toBe(false)
    }
    const stale = claudeReadingFromState(claudeState({ capturedAt: NOW - CLAUDE_USAGE_MAX_AGE_MS - 1 }), NOW)
    expect(stale).toEqual({ ok: false, error: "Claude usage reading is stale (older than 15m)" })
    const future = claudeReadingFromState(claudeState({ capturedAt: NOW + 120_000 }), NOW)
    expect(future.ok).toBe(false)
    const partial = claudeReadingFromState(claudeState({ windows: { fiveHour: { usedPercent: 20, resetAt: RESET_5H } } }), NOW)
    expect(partial.ok).toBe(true)
    if (partial.ok) expect(partial.windows.map((w) => w.id)).toEqual(["5h"])
    const past = claudeReadingFromState(claudeState({ windows: { fiveHour: { usedPercent: 20, resetAt: NOW - 1 } } }), NOW)
    expect(past.ok).toBe(false)
    const exhausted = claudeReadingFromState(claudeState({ windows: { fiveHour: { usedPercent: 100, resetAt: RESET_5H } } }), NOW)
    expect(exhausted.ok).toBe(true)
    if (exhausted.ok) {
      expect(exhausted.windows[0].limited).toBe(true)
      expect(exhausted.windows[0].remainingPercent).toBe(0)
    }
  })
})

describe("statusLine bridge CLI", () => {
  test("extracts from stdin, prints compact line, and writes only sanitized quota state", async () => {
    const root = await tempDir("bridge")
    const statePath = join(root, "claude-usage.json")
    const input = JSON.stringify({
      workspace: { current_dir: "/secret/work" },
      session_id: "SECRET-SESSION",
      rate_limits: {
        five_hour: { used_percentage: 23, resets_at: RESET_5H_S },
        seven_day: { used_percentage: 41, resets_at: RESET_WEEKLY_S },
      },
    })
    const result = spawnSync(process.execPath, [cart, "--state", statePath], { input, encoding: "utf8" })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("Claude 5h 23% used · 7d 41% used\n")
    expect(result.stderr).toBe("")
    const stateRaw = await readFile(statePath, "utf8")
    expect(stateRaw).not.toContain("SECRET")
    expect(stateRaw).not.toContain("/secret/work")
    const state = JSON.parse(stateRaw) as ClaudeUsageState
    expect(state.windows.fiveHour).toEqual({ usedPercent: 23, resetAt: RESET_5H })
    expect(state.windows.sevenDay).toEqual({ usedPercent: 41, resetAt: RESET_WEEKLY })
    expect(Math.abs(state.capturedAt - Date.now())).toBeLessThan(10_000)
    expect((await stat(statePath)).mode & 0o777).toBe(0o600)
  })

  test("preserves an existing status line via explicit --forward and falls back if it fails", async () => {
    const root = await tempDir("forward")
    const forwardState = join(root, "forward.json")
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 7, resets_at: RESET_5H_S } } })
    const forwarded = spawnSync(process.execPath, [cart, "--state", forwardState, "--forward", "printf 'EXISTING STATUS'"], { input, encoding: "utf8" })
    expect(forwarded.status).toBe(0)
    expect(forwarded.stdout).toBe("EXISTING STATUS\n")
    expect((await readClaudeUsageState(forwardState))?.windows.fiveHour?.usedPercent).toBe(7)

    const failing = spawnSync(process.execPath, [cart, "--state", join(root, "fail.json"), "--forward", "exit 7"], { input, encoding: "utf8" })
    expect(failing.status).toBe(0)
    expect(failing.stdout).toBe("Claude 5h 7% used\n")
    // Unit helper also returns wrapped output exactly.
    expect(await runStatusLineBridge(input, { statePath: join(root, "unit.json"), forward: "printf WRAPPED", now: NOW })).toBe("WRAPPED")
  })

  test("never overwrites existing state with malformed or window-less input and parses args/env", async () => {
    const root = await tempDir("preserve")
    const path = join(root, "claude-usage.json")
    await writeClaudeUsageState(claudeState(), path)
    const before = await readFile(path, "utf8")
    for (const input of ["not json", JSON.stringify({ rate_limits: {} }), JSON.stringify({ rate_limits: { seven_day: { used_percentage: 12, resets_at: 0 } } })]) {
      const result = spawnSync(process.execPath, [cart, "--state", path], { input, encoding: "utf8" })
      expect(result.status).toBe(0)
      expect(await readFile(path, "utf8")).toBe(before)
    }
    expect(parseStatusLineBridgeArgs(["--forward", "cmd", "--state", "p"], {})).toEqual({ forward: "cmd", statePath: "p", help: false })
    expect(parseStatusLineBridgeArgs([], { ZAI_USAGE_CLAUDE_STATUSLINE_FORWARD: "envcmd", ZAI_USAGE_CLAUDE_STATUSLINE_STATE: "envstate" })).toEqual({
      forward: "envcmd", statePath: "envstate", help: false,
    })
    expect(parseStatusLineBridgeArgs(["--help"], {})).toMatchObject({ help: true })
  })
})

describe("Claude subscription policy gating and sibling isolation", () => {
  test("requires explicit claudeUsage folder opt-in and never broadens provider policy", () => {
    const restrictions = parseRestrictions({ allowProviders: ["claude-agent"] }).restrictions
    const native = buildOpenCodePolicy([])
    expect(decideSubscription(native, restrictions, "claude").allowed).toBe(false)
    expect(decideSubscription(native, restrictions, "claude").reason).toContain("claudeUsage")
    expect(decideSubscription(native, restrictions, "claude", { claudeUsage: true }).allowed).toBe(true)
    // Provider restriction still wins even when enabled.
    expect(decideSubscription(native, parseRestrictions({ allowProviders: ["openai"] }).restrictions, "claude", { claudeUsage: true }).allowed).toBe(false)
    const nativeDeny = buildOpenCodePolicy([
      { path: "/test/opencode.jsonc", policies: [{ action: "provider.use", resource: "claude-agent", effect: "deny" }], experimentalPolicies: [], enabledProviders: undefined, disabledProviders: [], disabledModels: [], agentModels: {} },
    ])
    expect(decideSubscription(nativeDeny, restrictions, "claude", { claudeUsage: true }).allowed).toBe(false)
  })

  test("routing config layers carry claudeUsage per folder without sibling bleed", async () => {
    const root = await tempDir("layers")
    const global = join(root, "global.jsonc")
    await writeFile(global, JSON.stringify({ version: 1, models: {}, groups: {}, agents: {} }))
    const enabled = join(root, "enabled")
    const disabled = join(root, "disabled")
    const nested = join(enabled, "nested")
    await mkdir(join(enabled, ".opencode"), { recursive: true })
    await mkdir(join(disabled, ".opencode"), { recursive: true })
    await mkdir(join(nested, ".opencode"), { recursive: true })
    await writeFile(join(enabled, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, claudeUsage: true, restrictions: { allowProviders: ["claude-agent"] } }))
    await writeFile(join(disabled, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, restrictions: { allowProviders: ["claude-agent"] } }))
    await writeFile(join(nested, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, claudeUsage: false }))
    const load = (dir: string) => loadRoutingConfigForDirectory(dir, { globalPath: global, catalog })
    const a = await load(enabled)
    const b = await load(disabled)
    const c = await load(nested)
    expect(a.config?.claudeUsage).toBe(true)
    expect(b.config?.claudeUsage).toBe(false)
    // Inner folder may explicitly opt out; outer sibling remains enabled.
    expect(c.config?.claudeUsage).toBe(false)
    expect((await load(enabled)).config?.claudeUsage).toBe(true)
    expect(claudePolicy({ claudeUsage: a.config?.claudeUsage, restrictions: { allowProviders: ["claude-agent"] } }).subscription("claude").allowed).toBe(true)
    expect(claudePolicy({ claudeUsage: b.config?.claudeUsage, restrictions: { allowProviders: ["claude-agent"] } }).subscription("claude").allowed).toBe(false)
  })
})

describe("Claude in recommendations with unknown-quota fallback", () => {
  test("healthy Claude reading supplies headroom; partial/stale/unavailable fall back to unknown", () => {
    const validated = validateRoutingConfig(claudeRouting, catalog)
    expect(validated.errors).toEqual([])
    const config = validated.config as RoutingConfig
    const policy = claudePolicy({ claudeUsage: true })

    const healthy = recommend({ agent: "review" }, config, snapshotWith(claudeSub()), catalog, NOW, policy)
    expect(healthy.ordered[0].model).toBe("claude-agent/opus#medium")
    expect(healthy.ordered[0].quotaStatus).toBe("known")
    expect(healthy.ordered[0].headroom).toBe(60)
    expect(healthy.ordered[0].reason).toContain("claude 60% left")

    for (const [label, sub] of [
      ["partial", claudeSub({ windows: [hubWindow()] })],
      ["stale", claudeSub({ stale: true })],
      ["unavailable", claudeSub({ status: "error", error: "Claude bad" } as any)],
    ] as const) {
      const hub = snapshotWith(sub)
      expect(healthOfSubscription("claude", hub).status, label).not.toBe("ok")
      const result = recommend({ agent: "review" }, config, hub, catalog, NOW, policy)
      expect(result.ordered[0].model, label).toBe("claude-agent/opus#medium")
      expect(result.ordered[0].quotaStatus, label).toBe("unknown")
      expect(result.ordered[0].headroom, label).toBeNull()
      expect(result.ordered[0].reason, label).toContain("quota unknown (fallback:")
    }
    const noReading = recommend({ agent: "review" }, config, snapshotWith(), catalog, NOW, policy)
    expect(noReading.ordered[0].quotaStatus).toBe("unknown")
    expect(noReading.ordered[0].reason).toContain("quota unknown (fallback:")
  })

  test("fresh limited or actually exhausted Claude windows block even with unknown fallback", () => {
    const config = validateRoutingConfig(claudeRouting, catalog).config as RoutingConfig
    const policy = claudePolicy({ claudeUsage: true })
    const exhausted = claudeSub({
      windows: [
        hubWindow({ usedPercent: 100, remainingPercent: 0 }),
        hubWindow({ id: "weekly", label: "Weekly", usedPercent: 40, remainingPercent: 60, resetAt: RESET_WEEKLY }),
      ],
    })
    const result = recommend({ agent: "review" }, config, snapshotWith(exhausted), catalog, NOW, policy)
    expect(result.ordered).toEqual([])
    expect(result.discouraged.find((item) => item.model === "claude-agent/opus#medium")?.reason).toContain("fully exhausted")

    const limited = claudeSub({
      windows: [
        hubWindow({ usedPercent: 80, remainingPercent: 20, limited: true }),
        hubWindow({ id: "weekly", label: "Weekly", usedPercent: 40, remainingPercent: 60, resetAt: RESET_WEEKLY }),
      ],
    })
    const limitedResult = recommend({ agent: "review" }, config, snapshotWith(limited), catalog, NOW, policy)
    expect(limitedResult.ordered).toEqual([])
    expect(limitedResult.discouraged.find((item) => item.model === "claude-agent/opus#medium")?.reason).toContain("limited")
  })

  test("folder opt-out or native provider deny prevents Claude model use; catalog shows fallback state", () => {
    const config = validateRoutingConfig(claudeRouting, catalog).config as RoutingConfig
    const disabledPolicy = claudePolicy({ claudeUsage: false })
    // Model is still allowed by provider policy, reading disabled: unknown fallback is used.
    const fallback = recommend({ agent: "review" }, config, snapshotWith(claudeSub()), catalog, NOW, disabledPolicy)
    expect(fallback.ordered[0].quotaStatus).toBe("unknown")
    expect(fallback.ordered[0].reason).toContain("not enabled")
    const deniedPolicy = claudePolicy({ claudeUsage: true, nativePolicies: [{ action: "provider.use", resource: "claude-agent", effect: "deny" }] })
    const denied = recommend({ agent: "review" }, config, snapshotWith(claudeSub()), catalog, NOW, deniedPolicy)
    expect(denied.ordered).toEqual([])
    const text = modelCatalogText(config, snapshotWith(claudeSub()), catalog, NOW, undefined, claudePolicy({ claudeUsage: true }))
    expect(text).toContain("claude:ok")
    expect(text).toContain("fallback:quota unknown")
  })

  test("compact hub UI exposes Claude card, pill and unavailable/policy tooltip", () => {
    const hub = snapshotWith(claudeSub())
    const cards = hubCards(hub, NOW)
    expect(cards.map((card) => card.id)).toEqual(["claude"])
    expect(cards[0].name).toBe("Claude")
    expect(cards[0].weeklyRemaining).toBe(60)
    expect(cards[0].shortRemaining).toBe(80)
    expect(cards[0].hover).toContain("Claude")
    expect(cards[0].hover).toContain("Weekly 60% left")
    expect(hubPillText(hub, NOW)).toBe("Claude 60%")
    const disabledHub: HubSnapshot = {
      ok: false,
      subscriptions: [unavailableSubscription("claude", "Claude", "excluded by effective policy: Claude usage is not enabled", "OpenCode policy", 0)],
      fetchedAt: NOW,
    }
    const lines = unavailableLines(disabledHub)
    expect(lines).toHaveLength(1)
    expect(lines[0].text).toBe("Claude quota unavailable")
    expect(lines[0].tooltip).toContain("claudeUsage")
    expect(hubCards(disabledHub, NOW)).toEqual([])
  })
})

describe("server plugin integration: policy-gated Claude reads and per-session isolation", () => {
  test("only enabled, provider-allowed folder reads Claude state; siblings stay isolated", async () => {
    const root = await tempDir("plugin")
    const stateRoot = join(root, "state")
    await mkdir(join(stateRoot, "opencode"), { recursive: true })
    // Prevent localServiceAuth from contacting the real OpenCode service.
    await writeFile(join(stateRoot, "opencode", "service.json"), JSON.stringify({ url: "http://127.0.0.1:9", password: "pw" }))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = stateRoot
    const statePath = join(stateRoot, "opencode", "zai-usage", "claude-usage.json")
    await writeClaudeUsageState({
      version: 1,
      capturedAt: Date.now(),
      windows: {
        fiveHour: { usedPercent: 25, resetAt: Date.now() + 2 * 3_600_000 },
        sevenDay: { usedPercent: 50, resetAt: Date.now() + 3 * 86_400_000 },
      },
    }, statePath)
    const routingPath = join(root, "global-routing.jsonc")
    await writeFile(
      routingPath,
      JSON.stringify({
        version: 1,
        models: {
          "claude-agent/opus#medium": { providerSubscriptions: ["claude"], quota: "unknown", cost: "premium", variants: ["medium"], strengths: ["review"] },
        },
        groups: {},
        agents: { general: { models: ["claude-agent/opus#medium"], groups: [] } },
      }),
    )
    const location = join(root, "tree")
    const dirA = join(location, "a-enabled")
    const dirB = join(location, "b-not-enabled")
    const dirC = join(location, "c-provider-restricted")
    for (const dir of [dirA, dirB, dirC]) await mkdir(join(dir, ".opencode"), { recursive: true })
    await writeFile(join(dirA, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, claudeUsage: true, restrictions: { allowProviders: ["claude-agent"] } }))
    await writeFile(join(dirB, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, restrictions: { allowProviders: ["claude-agent"] } }))
    await writeFile(join(dirC, ".opencode", "model-routing.jsonc"), JSON.stringify({ version: 1, claudeUsage: true, restrictions: { allowProviders: ["openai"] } }))

    const sessions: Record<string, string> = { ses_a: dirA, ses_b: dirB, ses_c: dirC }
    let rpc: Record<string, (input?: unknown) => Promise<any>> = {}
    const tools = new Map<string, (input: unknown, context?: any) => Promise<any>>()
    let gptSpawns = 0
    const realFetch = globalThis.fetch
    const fetchCalls: string[] = []
    globalThis.fetch = (async (input: any) => {
      const url = String(typeof input === "string" ? input : input.url)
      fetchCalls.push(url)
      throw new Error("no network in test")
    }) as unknown as typeof fetch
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
          gptSpawn: () => { gptSpawns++; throw new Error("gpt must not spawn here") },
        },
        event: { subscribe: () => (async function* () { await new Promise(() => {}) })() },
        rpc: { register: async (_def: unknown, methods: Record<string, any>) => { rpc = methods; return { events: { emit: async () => {} } } } },
        tool: { transform: async (fn: (editor: any) => void) => { fn({ add: (spec: any) => tools.set(spec.name, spec.execute) }) } },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        session: {
          list: async () => ({ data: [] }),
          get: async ({ sessionID }: { sessionID: string }) => (sessions[sessionID] ? { id: sessionID, location: { directory: sessions[sessionID] } } : undefined),
          synthetic: async () => ({}),
        },
        provider: { get: async () => ({ data: { settings: {} } }) },
        model: { list: async () => ({ data: [] }) },
      }
      cleanup = (await plugin.setup(ctx)) as (() => void | Promise<void>) | undefined
      const readHub = async (sessionID: string) => {
        const result = await tools.get("usage_snapshot")!({ force: true, format: "json" }, { sessionID })
        return JSON.parse(result.content) as HubSnapshot
      }

      const hubA = await readHub("ses_a")
      const claudeA = hubA.subscriptions.find((sub) => sub.id === "claude")!
      expect(claudeA.status).toBe("ok")
      expect(claudeA.windows.map((w) => w.id)).toEqual(["5h", "weekly"])
      expect(claudeA.windows[0].remainingPercent).toBe(75)
      expect(hubA.subscriptions.filter((sub) => ["zai", "go", "gpt", "gemini"].includes(sub.id)).every((sub) => sub.error?.startsWith("excluded by effective policy"))).toBe(true)
      expect(gptSpawns).toBe(0)
      const recA = await tools.get("model_recommendations")!({ agent: "general", force: true }, { sessionID: "ses_a" })
      expect(recA.metadata.ordered).toEqual(["claude-agent/opus#medium"])
      expect(recA.metadata.policy.join(" ")).toContain("Claude usage opt-in: enabled")

      const hubB = await readHub("ses_b")
      const claudeB = hubB.subscriptions.find((sub) => sub.id === "claude")!
      expect(claudeB.status).toBe("unavailable")
      expect(claudeB.fetchedAt).toBe(0)
      expect(claudeB.error).toContain("excluded by effective policy")
      expect(claudeB.error).toContain("claudeUsage")
      const recB = await tools.get("model_recommendations")!({ agent: "general", force: true }, { sessionID: "ses_b" })
      expect(recB.metadata.ordered).toEqual(["claude-agent/opus#medium"])
      const contentB = String(recB.content)
      expect(contentB).toContain("quota unknown (fallback:")
      // Provider restriction excludes Claude even though claudeUsage is enabled.
      const hubC = await readHub("ses_c")
      const claudeC = hubC.subscriptions.find((sub) => sub.id === "claude")!
      expect(claudeC.status).toBe("unavailable")
      expect(claudeC.error).toContain("excluded by effective policy")
      const recC = await tools.get("model_recommendations")!({ agent: "general", model: "claude-agent/opus#medium", force: true }, { sessionID: "ses_c" })
      expect(recC.metadata.ordered).toEqual([])
      expect(String(recC.content)).toContain("blocked by policy")

      // Re-read A after B/C: per-directory cache did not bleed.
      const hubA2 = await readHub("ses_a")
      expect(hubA2.subscriptions.find((sub) => sub.id === "claude")?.status).toBe("ok")
      // Only local service policy lookups hit fetch; no quota-subscription endpoints did.
      expect(fetchCalls.every((url) => url.includes("/api/config") || url.includes("/api/model") || url.includes("/api/agent"))).toBe(true)
    } finally {
      await cleanup?.()
      globalThis.fetch = realFetch
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
    }
  })
})
