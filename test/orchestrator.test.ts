import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { validateRoutingConfig } from "../routing.js"
import { mkdir, writeFile, readdir, readFile } from "node:fs/promises"
import plugin from "../index.js"
import {
  HANDOFF_GUIDANCE,
  MAIN_GUIDANCE,
  ORCHESTRATOR_AGENT_ID,
  ORCHESTRATOR_DENIED_PERMISSIONS,
  ORCHESTRATOR_DESCRIPTION,
  ORCHESTRATOR_PROMPT,
  registerOrchestratorAgent,
  type AgentPermissionRule,
  type OrchestratorAgentLike,
  type OrchestratorEditorLike,
} from "../orchestrator.js"

type StoredAgent = {
  id: string
  description?: string
  mode: "subagent" | "primary" | "all"
  system?: string
  model?: unknown
  permissions: AgentPermissionRule[]
}

function defaultOrchestratorAgent(): StoredAgent {
  return {
    id: ORCHESTRATOR_AGENT_ID,
    mode: "primary",
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*.env.*", effect: "ask" },
      { action: "read", resource: "*.env.example", effect: "allow" },
    ],
  }
}

function fakeEditor(initial: Record<string, StoredAgent> = {}) {
  const agents = new Map<string, StoredAgent>(Object.entries(initial))
  let updates = 0
  const editor: OrchestratorEditorLike = {
    get: (id) => agents.get(id),
    update: (id, update) => {
      updates++
      let agent = agents.get(id)
      if (!agent) {
        agent = defaultOrchestratorAgent()
        agents.set(id, agent)
      }
      update(agent as OrchestratorAgentLike)
    },
  }
  return { editor, agents, updates: () => updates }
}

const tempRoots: string[] = []
async function tempDir(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `zai-orchestrator-${label}-`))
  tempRoots.push(root)
  return root
}

afterAll(async () => {
  for (const root of tempRoots) await rm(root, { recursive: true, force: true })
})

describe("bundled portable orchestrator", () => {
  test("prompt preserves reporting/delegation and has no hardcoded paths, models or global dependencies", () => {
    expect(ORCHESTRATOR_PROMPT).toContain("# Harness")
    expect(ORCHESTRATOR_PROMPT).toContain("# Rounds")
    expect(ORCHESTRATOR_PROMPT).toContain("# Workers")
    expect(ORCHESTRATOR_PROMPT).toContain("# Model budget")
    expect(ORCHESTRATOR_PROMPT).toContain("# Questions")
    expect(ORCHESTRATOR_PROMPT).toContain("# Report")
    expect(ORCHESTRATOR_PROMPT).toContain("QUESTION:")
    expect(ORCHESTRATOR_PROMPT).toContain("DONE: the outcome")
    expect(ORCHESTRATOR_PROMPT).toContain("CHANGED:")
    expect(ORCHESTRATOR_PROMPT).toContain("VERIFIED:")
    expect(ORCHESTRATOR_PROMPT).toContain("OPEN:")
    expect(ORCHESTRATOR_PROMPT).toContain("<background-result>")
    expect(ORCHESTRATOR_PROMPT).toContain("subagent")
    expect(ORCHESTRATOR_PROMPT).toContain("Before EVERY delegation")
    expect(ORCHESTRATOR_PROMPT).toContain("parallel/Code Mode batches, retries, follow-ups, continuations")
    expect(ORCHESTRATOR_PROMPT).toContain("Never rely on stale numbers")
    expect(ORCHESTRATOR_PROMPT).toContain("/model-hub")
    expect(ORCHESTRATOR_PROMPT).toContain("usage_snapshot")
    expect(ORCHESTRATOR_PROMPT).toContain("model_recommendations")
    expect(ORCHESTRATOR_PROMPT).toContain("Never assign a model whose subscription is exhausted or limited")
    expect(ORCHESTRATOR_PROMPT).toContain("agent default or inherited model must not bypass this check")
    expect(ORCHESTRATOR_PROMPT).toContain("cheap capable coordinator")
    expect(ORCHESTRATOR_PROMPT).toContain("do substantive work yourself only for tiny unavoidable coordination")
    expect(ORCHESTRATOR_PROMPT).toContain("capable lower-cost model")
    expect(ORCHESTRATOR_PROMPT).toContain("GPT Sol")
    expect(ORCHESTRATOR_PROMPT).toContain("consult a stronger eligible model")
    expect(ORCHESTRATOR_PROMPT).toContain("Never delegate recursively")
    expect(ORCHESTRATOR_PROMPT).toContain("peak-usage schedules")
    expect(ORCHESTRATOR_PROMPT).toContain("no confirmed peak schedule")
    expect(ORCHESTRATOR_PROMPT).toContain("unknown rather than confirmed off-peak")
    for (const text of [ORCHESTRATOR_PROMPT, MAIN_GUIDANCE, HANDOFF_GUIDANCE]) {
      expect(text).not.toMatch(/~\/\.config|\/home\/|zai-coding-plan|opencode-go|glm-\d|gpt-\d|claude-agent|opencode\.jsonc|deepseek|hy4-flash/)
      expect(text).not.toMatch(/glm-|gpt-|deepseek/)
    }
    expect(MAIN_GUIDANCE).toContain("Before EVERY delegation")
    expect(MAIN_GUIDANCE).toContain("Never assign a model whose subscription is exhausted or limited")
    expect(MAIN_GUIDANCE).toContain("cheap capable coordinator")
    expect(MAIN_GUIDANCE).toContain("model_routing_setup")
    expect(HANDOFF_GUIDANCE).toContain("fresh usage_snapshot")
    expect(HANDOFF_GUIDANCE).toContain("cheap capable coordinator")
    expect(ORCHESTRATOR_DESCRIPTION).toContain("Coordinates a piece of work end to end")
    expect(ORCHESTRATOR_DESCRIPTION).toContain("delegates implementation/research/review")
    expect(ORCHESTRATOR_DESCRIPTION).toContain("verifies results and reports back")
  })

  test("registers only when absent: subagent mode, two narrow deny rules, defaults preserved", () => {
    const { editor, agents, updates } = fakeEditor()
    // Seed an unrelated agent to prove it is untouched.
    agents.set("other", { id: "other", mode: "primary", description: "keep me", permissions: [{ action: "*", resource: "*", effect: "allow" }] })
    const before = JSON.stringify(agents.get("other"))

    // update() on a missing id creates Agent.Info.default-like values before the callback.
    const backing = fakeEditor()
    const result = registerOrchestratorAgent(backing.editor)
    expect(result).toBe("created")
    expect(backing.updates()).toBe(1)
    const created = backing.agents.get(ORCHESTRATOR_AGENT_ID)!
    expect(created.mode).toBe("subagent")
    expect(created.description).toBe(ORCHESTRATOR_DESCRIPTION)
    expect(created.system).toBe(ORCHESTRATOR_PROMPT)
    expect(created.model).toBeUndefined()
    expect(created.permissions.slice(0, 4)).toEqual(defaultOrchestratorAgent().permissions)
    expect(created.permissions.slice(-2)).toEqual([...ORCHESTRATOR_DENIED_PERMISSIONS])
    expect(created.permissions.filter((rule) => rule.action === "question" && rule.effect === "deny")).toHaveLength(1)
    expect(created.permissions.filter((rule) => rule.action === "subagent" && rule.resource === "orchestrator" && rule.effect === "deny")).toHaveLength(1)

    // A second registration sees the created agent and changes nothing.
    const again = registerOrchestratorAgent(backing.editor)
    expect(again).toBe("existing")
    expect(backing.updates()).toBe(1)
    expect(JSON.stringify(backing.agents.get(ORCHESTRATOR_AGENT_ID))).toBe(JSON.stringify(created))

    // The unrelated agent stays byte-identical.
    expect(JSON.stringify(agents.get("other"))).toBe(before)
  })

  test("preserves an existing user or workspace orchestrator override untouched", () => {
    const userOverride: StoredAgent = {
      id: ORCHESTRATOR_AGENT_ID,
      mode: "primary",
      description: "User custom orchestrator",
      system: "User custom prompt",
      model: { providerID: "example", id: "custom-model" },
      permissions: [{ action: "edit", resource: "src/**", effect: "deny" }],
    }
    const { editor, agents, updates } = fakeEditor({ [ORCHESTRATOR_AGENT_ID]: userOverride })
    const before = JSON.stringify(agents.get(ORCHESTRATOR_AGENT_ID))
    const result = registerOrchestratorAgent(editor)
    expect(result).toBe("existing")
    expect(updates()).toBe(0)
    expect(JSON.stringify(agents.get(ORCHESTRATOR_AGENT_ID))).toBe(before)
  })

  test("can be disabled explicitly without touching any agent", () => {
    const { editor, updates } = fakeEditor()
    expect(registerOrchestratorAgent(editor, { enabled: false })).toBe("disabled")
    expect(updates()).toBe(0)
  })

  test("plugin setup wires the transform and cleanup disposes it; option disables registration", async () => {
    for (const enabled of [true, false]) {
      const root = await tempDir(enabled ? "enabled" : "disabled")
      let disposed = 0
      let registrations = 0
      const seen: string[] = []
      const stored = new Map<string, StoredAgent>()
      const editor: OrchestratorEditorLike = {
        get: (id) => stored.get(id),
        update: (id, update) => {
          seen.push(id)
          let agent = stored.get(id)
          if (!agent) {
            agent = defaultOrchestratorAgent()
            stored.set(id, agent)
          }
          update(agent as OrchestratorAgentLike)
        },
      }
      const folder = join(root, ".opencode")
      await mkdir(folder)
      await writeFile(join(folder, "model-routing.jsonc"), '{"restrictions":{"denyProviders":["blocked"]}}')
      let hook: any
      const tools = new Map<string, any>()
      const ctx: any = {
        location: { directory: root },
        options: {
          apiKey: "test-key",
          minIntervalMs: 0,
          hubMinIntervalMs: 0,
          timeoutMs: 500,
          warnEnabled: false,
          refreshAfterTurn: false,
          warnPeriodicMs: 0,
          orchestratorAgent: enabled,
          routingConfigPath: join(root, "global.jsonc"),
          gptSpawn: () => { throw new Error("must not spawn") },
        },
        agent: {
          transform: async (fn: (e: OrchestratorEditorLike) => void) => {
            registrations++
            fn(editor)
            return { dispose: async () => { disposed++ } }
          },
        },
        event: { subscribe: () => (async function* () { await new Promise(() => {}) })() },
        rpc: { register: async () => ({ events: { emit: async () => {} } }) },
        tool: { transform: async (fn: any) => fn({ add: (spec: any) => tools.set(spec.name, spec.execute) }) },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        session: {
          hook: async (name: string, callback: any) => {
            expect(name).toBe("context")
            hook = callback
            return { dispose: async () => { disposed++ } }
          },
          list: async () => ({ data: [] }),
          get: async ({ sessionID: id }: any) => id === "missing" ? undefined : { id, parentID: id === "child" ? "root" : undefined },
        },
        provider: { get: async () => ({ data: { settings: {} } }) },
        model: { list: async () => ({ data: [
          { providerID: "allowed", id: "one", enabled: true },
          { providerID: "blocked", id: "two", enabled: true },
          { providerID: "allowed", id: "three", enabled: false },
        ] }) },
      }
      const cleanup = await plugin.setup(ctx)
      expect(registrations).toBe(1)
      const request = { system: [{ type: "text", text: "Existing instructions" }], sessionID: "root", agent: "build" }
      for (const sessionID of ["child", "missing"]) await hook({ ...request, sessionID })
      await hook({ ...request, agent: "orchestrator" })
      expect(request.system).toHaveLength(1)
      await hook(request)
      await hook(request)
      expect(request.system).toHaveLength(2)
      expect(request.system[0].text).toBe("Existing instructions")
      expect(request.system[1].text).toMatch(/usage_snapshot.*model_recommendations/)
      expect(request.system[1].text.includes("orchestrator subagent")).toBe(enabled)
      const setup = tools.get("model_routing_setup")
      const { metadata, content } = await setup({})
      expect(content).toContain("explicit approval")
      expect(validateRoutingConfig(metadata.starter).valid).toBe(true)
      expect(Object.keys(metadata.starter.models)).toEqual(["allowed/one"])
      expect(await readdir(root)).toEqual([".opencode"])
      expect(metadata.existing).toBe(false)
      // Existing global routing config is read-only and preserved; the guide asks for an additive approved merge.
      const existingText = '{"version":1,"models":{"allowed/one":{"quota":"unknown"}},"groups":{},"agents":{}}'
      await writeFile(join(root, "global.jsonc"), existingText)
      const existingResult = await setup({}, { sessionID: "root" })
      expect(existingResult.metadata.existing).toBe(true)
      expect(existingResult.content).toContain("Existing routing config found")
      expect(existingResult.content).toContain("preserve all existing entries")
      expect(await readFile(join(root, "global.jsonc"), "utf8")).toBe(existingText)
      ctx.model.list = async () => ({ data: [] })
      expect((await setup({})).metadata.starter).toBeNull()
      if (enabled) {
        expect(seen).toEqual([ORCHESTRATOR_AGENT_ID])
        expect(stored.get(ORCHESTRATOR_AGENT_ID)?.mode).toBe("subagent")
        expect(stored.get(ORCHESTRATOR_AGENT_ID)?.system).toBe(ORCHESTRATOR_PROMPT)
      } else {
        expect(seen).toEqual([])
        expect(stored.size).toBe(0)
      }
      await (cleanup as (() => Promise<void>))?.()
      expect(disposed).toBe(2)
    }
  })
})
