import { describe, expect, test } from "bun:test"
import { readGptQuota, sanitizeRateLimits, windowIdentity, type SpawnLike } from "../gpt.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)

function fakeSpawn(lines: unknown[], argvLog: string[][] = []): (argv: readonly string[]) => SpawnLike {
  return (argv: readonly string[]) => {
    argvLog.push([...argv])
    const encoder = new TextEncoder()
    let consumed = false
    return {
      stdin: { write: () => 0 },
      stdout: (async function* () {
        for (const line of lines) yield encoder.encode(JSON.stringify(line) + "\n")
        // Wait until killed so the reader exercises its own completion/kill path.
        if (!consumed) await new Promise(() => {})
      })(),
      kill: () => { consumed = true },
      exited: new Promise(() => {}),
    }
  }
}

function resultLine(result: unknown, id = 2) {
  return { jsonrpc: "2.0", id, result }
}

const codexResult = {
  accountId: "acct_SHOULD_NOT_LEAK",
  ordinaryUsageAllowed: true,
  credits: { balance: "secret-balance" },
  rateLimitsByLimitId: {
    codex: {
      limitId: "codex",
      planType: "plus",
      primary: { usedPercent: 49, windowDurationMins: 300, resetsAt: Math.floor(NOW / 1000) + 3600 },
      secondary: { usedPercent: 23, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 },
    },
  },
  rateLimits: null,
}

describe("official codex app-server GPT adapter (fake process)", () => {
  test("sanitizes only quota fields, honoring rateLimitsByLimitId.codex", async () => {
    const argvLog: string[][] = []
    const spawn = fakeSpawn([resultLine({ codexHome: "/secret/path", userAgent: "secret-agent" }, 1), resultLine(codexResult)], argvLog)
    const out = await readGptQuota({ spawn, timeoutMs: 1_000 })
    expect(argvLog).toEqual([["/usr/bin/codex", "app-server"]])
    expect(out.ok).toBe(true)
    expect(out.limitId).toBe("codex")
    expect(out.ordinaryUsageAllowed).toBe(true)
    expect(out.windows).toEqual([
      { id: "5h", label: "5h", kind: "coding", usedPercent: 49, windowDurationMins: 300, resetsAtSeconds: Math.floor(NOW / 1000) + 3600 },
      { id: "weekly", label: "Weekly", kind: "coding", usedPercent: 23, windowDurationMins: 10080, resetsAtSeconds: Math.floor(NOW / 1000) + 604800 },
    ])
    const serialized = JSON.stringify(out)
    expect(serialized).not.toContain("acct_SHOULD_NOT_LEAK")
    expect(serialized).not.toContain("secret-balance")
    expect(serialized).not.toContain("/secret/path")
    expect(serialized).not.toContain("secret-agent")
  })

  test("falls back to rateLimits and honors partial/single windows honestly", async () => {
    const single = {
      rateLimitsByLimitId: null,
      rateLimits: { limitId: "codex", primary: { usedPercent: 49, windowDurationMins: 300, resetsAt: Math.floor(NOW / 1000) + 3600 }, secondary: null },
    }
    const out = await readGptQuota({ spawn: fakeSpawn([resultLine(single)]) })
    expect(out.ok).toBe(true)
    expect(out.windows).toHaveLength(1)
    expect(out.windows[0].id).toBe("5h")
    expect(out.windows.some((w) => w.id === "weekly")).toBe(false)
  })

  test("ordinaryUsageAllowed false or invalid windows are unavailable", async () => {
    expect(sanitizeRateLimits({ ...codexResult, ordinaryUsageAllowed: false }).ok).toBe(false)
    expect(sanitizeRateLimits({ rateLimits: { primary: { usedPercent: null }, secondary: null } }).ok).toBe(false)
    expect(sanitizeRateLimits({ rateLimits: { primary: { usedPercent: 49, windowDurationMins: 300, resetsAt: 12 } } }).windows[0].resetsAtSeconds).toBeNull()
  })

  test("timeout kills the bounded process and returns a quiet error", async () => {
    const start = Date.now()
    let killed = false
    const spawn = (): SpawnLike => ({
      stdin: { write: () => 0 },
      stdout: (async function* () { await new Promise(() => {}) })(),
      kill: () => { killed = true },
      exited: new Promise(() => {}),
    })
    const out = await readGptQuota({ spawn, timeoutMs: 600 })
    expect(out.ok).toBe(false)
    expect(out.error).toContain("timed out")
    expect(killed).toBe(true)
    expect(Date.now() - start).toBeLessThan(2_000)
  })

  test("window duration identity maps known and partial durations", () => {
    expect(windowIdentity(300)).toEqual({ id: "5h", label: "5h" })
    expect(windowIdentity(10080)).toEqual({ id: "weekly", label: "Weekly" })
    expect(windowIdentity(1440)).toEqual({ id: "1d", label: "1d" })
    expect(windowIdentity(null)).toEqual({ id: "codex-window", label: "Codex" })
  })
})