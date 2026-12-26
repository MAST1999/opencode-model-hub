import { describe, expect, test } from "bun:test"
import {
  decorateSubscription,
  paceAlertText,
  paceAlerts,
  paceWarnCycle,
  paceWarnKey,
  unavailableSubscription,
  type HubSnapshot,
} from "../hub.js"
import type { UsageWindow } from "../rpc.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)
const RESET_5H = NOW + 4 * 3_600_000 // 20% elapsed

function win(o: Partial<UsageWindow> = {}): UsageWindow {
  return { id: "5h", label: "5h", kind: "coding", usedPercent: 10, remainingPercent: 90, resetAt: RESET_5H, used: null, quota: null, remaining: null, ...o }
}

function sub(id: string, windows: UsageWindow[], stale = false) {
  return decorateSubscription(
    { id, name: id === "go" ? "OpenCode Go" : id === "zai" ? "Z.AI Coding Plan" : "ChatGPT / Codex", status: "ok", level: "", windows, fetchedAt: NOW, source: "x", stale, integration: "x" },
    [],
    NOW,
  )
}

describe("ahead-of-pace advisory warnings", () => {
  test("warns on ahead lower usage (40% used at 20% elapsed), not on even/under pace", () => {
    const ahead = sub("go", [win({ usedPercent: 40, remainingPercent: 60 })])
    const alerts = paceAlerts(ahead, NOW)
    expect(alerts.map((a) => a.reason)).toEqual(["ahead"])
    const text = paceAlertText(ahead, alerts[0], NOW)
    expect(text).toContain("ahead of pace")
    expect(text).toContain("40% used")
    expect(text).toContain("20% of the window elapsed")
    expect(text).toContain("advisory")
    expect(text).not.toMatch(/primary|spare|75%|90%|downgrade|block/)

    const under = sub("go", [win({ usedPercent: 5, remainingPercent: 95 })])
    expect(paceAlerts(under, NOW)).toEqual([])
  })

  test("ignores MCP, ZAI monthly display-only windows, stale and unavailable sources", () => {
    const mixed = sub("zai", [
      win({ id: "mcp", label: "MCP", kind: "mcp", usedPercent: 99, remainingPercent: 1 }),
      win({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 99, remainingPercent: 1 }),
      win({ usedPercent: 10, remainingPercent: 90 }),
    ])
    expect(paceAlerts(mixed, NOW)).toEqual([])
    expect(paceAlerts(sub("go", [win({ usedPercent: 40, remainingPercent: 60 })], true), NOW)).toEqual([])
    expect(paceAlerts(unavailableSubscription("gpt", "ChatGPT / Codex", "unavailable", "x", 0), NOW)).toEqual([])
  })

  test("limited and fully exhausted windows warn, and dedup key changes per reset cycle", () => {
    const limited = sub("gpt", [win({ usedPercent: 20, remainingPercent: 80, limited: true })])
    expect(paceAlerts(limited, NOW)[0].reason).toBe("limited")
    const full = sub("gpt", [win({ usedPercent: 100, remainingPercent: 0 })])
    expect(paceAlerts(full, NOW)[0].reason).toBe("exhausted")
    const key = paceWarnKey("ses_1", "gpt", limited.windows[0])
    expect(key).toBe("ses_1/gpt/5h")
    expect(paceWarnCycle(limited.windows[0])).not.toBe(paceWarnCycle({ ...limited.windows[0], resetAt: RESET_5H + 3_600_000 }))
  })

  test("snapshot examples preserve equal treatment: 93% ZAI under pace eligible, Go monthly 89% not blocked", async () => {
    const { recommend } = await import("../routing.js")
    const { parseJSONC, validateRoutingConfig } = await import("../routing.js")
    const { readFileSync } = await import("node:fs")
    const config = validateRoutingConfig(parseJSONC(readFileSync(new URL("../model-routing.example.jsonc", import.meta.url), "utf8"))).config!
    const zai = sub("zai", [win({ usedPercent: 2, remainingPercent: 98 }), win({ id: "weekly", label: "Weekly", usedPercent: 93, remainingPercent: 7, resetAt: NOW + 3 * 86_400_000 })])
    const go = sub("go", [
      win({ usedPercent: 5, remainingPercent: 95 }),
      win({ id: "weekly", label: "Weekly", usedPercent: 18, remainingPercent: 82, resetAt: NOW + 3 * 86_400_000 }),
      win({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 89, remainingPercent: 11, resetAt: NOW + 12 * 86_400_000 }),
    ])
    const hub: HubSnapshot = { ok: true, subscriptions: [zai, go], fetchedAt: NOW }
    const rec = recommend({ agent: "review" }, config, hub, undefined, NOW)
    expect(rec.ordered.some((o) => o.model === "zai-coding-plan/glm-5.4#high")).toBe(true)
    expect(rec.ordered.some((o) => o.model.startsWith("opencode-go/"))).toBe(true)
    // 93% weekly with a projection before reset is an advisory notice, not a demotion.
    expect(paceAlerts(zai, NOW).every((a) => a.reason === "ahead" || a.reason === "projected")).toBe(true)
    // Go monthly 89% is unrestricted for routing; any alert is advisory only.
    expect(paceAlerts(go, NOW).every((a) => a.reason === "ahead" || a.reason === "projected")).toBe(true)
  })
})