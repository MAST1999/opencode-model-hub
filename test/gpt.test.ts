import { describe, expect, test } from "bun:test"
import { readGptQuota, sanitizeRateLimits, windowIdentity, type SpawnLike } from "../gpt.js"

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0)

function fakeSpawn(lines: unknown[], argvLog: string[][] = [], written: string[] = []): (argv: readonly string[]) => SpawnLike {
  return (argv: readonly string[]) => {
    argvLog.push([...argv])
    const encoder = new TextEncoder()
    let consumed = false
    return {
      stdin: {
        write: (data: string | Uint8Array) => {
          written.push(typeof data === "string" ? data : new TextDecoder().decode(data))
          return 0
        },
      },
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
    expect(out.planType).toBe("plus")
    expect(out.notApplicableWindows).toEqual([])
    expect(out.notReportedWindows).toEqual([])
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
    expect(out.planType).toBeNull()
    expect(out.notApplicableWindows).toEqual([])
    expect(out.notReportedWindows).toEqual(["weekly"])
    expect(out.applicabilityBasis).toContain("Weekly is not reported, not confirmed non-applicable")
  })

  test("ordinaryUsageAllowed false keeps reported windows marked limited, not temporarily unavailable", async () => {
    const out = sanitizeRateLimits({ ...codexResult, ordinaryUsageAllowed: false })
    expect(out.ok).toBe(true)
    expect(out.ordinaryUsageAllowed).toBe(false)
    expect(out.windows.map((w) => w.id)).toEqual(["5h", "weekly"])
    expect(out.windows.map((w) => w.usedPercent)).toEqual([49, 23])
  })

  test("explicit null ordinaryUsageAllowed is unavailable, never inferred healthy from percentages", async () => {
    const out = sanitizeRateLimits({ ...codexResult, ordinaryUsageAllowed: null })
    expect(out.ok).toBe(false)
    expect(out.ordinaryUsageAllowed).toBeNull()
    expect(out.windows).toEqual([])
    expect(out.error).toContain("ordinary usage")
  })

  test("invalid windows or blocked permission without windows are unavailable", async () => {
    expect(sanitizeRateLimits({ rateLimits: { primary: { usedPercent: null }, secondary: null } }).ok).toBe(false)
    expect(sanitizeRateLimits({ rateLimits: { primary: { usedPercent: 49, windowDurationMins: 300, resetsAt: 12 } } }).windows[0].resetsAtSeconds).toBeNull()
    expect(sanitizeRateLimits({ ...codexResult, ordinaryUsageAllowed: false, rateLimitsByLimitId: { codex: { limitId: "codex", primary: null, secondary: null } } }).ok).toBe(false)
  })

  test("live 0.180 shape: weekly window in primary with secondary null reports weekly only, no invented 5h", async () => {
    const liveShape = {
      ordinaryUsageAllowed: true,
      rateLimits: { limitId: "codex", primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 }, secondary: null },
      rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 }, secondary: null } },
    }
    const out = await readGptQuota({ spawn: fakeSpawn([resultLine(liveShape)]) })
    expect(out.ok).toBe(true)
    expect(out.windows).toEqual([
      { id: "weekly", label: "Weekly", kind: "coding", usedPercent: 0, windowDurationMins: 10080, resetsAtSeconds: Math.floor(NOW / 1000) + 604800 },
    ])
    expect(out.windows.some((w) => w.id === "5h")).toBe(false)
    // No planType in this fixture: the missing 5h is ambiguous, not confirmed non-applicable.
    expect(out.planType).toBeNull()
    expect(out.notApplicableWindows).toEqual([])
    expect(out.notReportedWindows).toEqual(["5h"])
    expect(out.applicabilityBasis).toContain("5h is not reported, not confirmed non-applicable")
    expect(out.applicabilityBasis).toContain("Do not infer a missing window is exhausted or 100% remaining")
  })

  test("live Pro Lite weekly-only shape does not establish whether 5h applies", async () => {
    const liveShape = {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        planType: "prolite",
        primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 },
        secondary: null,
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          planType: "prolite",
          primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 },
          secondary: null,
        },
      },
    }
    const out = await readGptQuota({ spawn: fakeSpawn([resultLine(liveShape)]) })
    expect(out.ok).toBe(true)
    expect(out.planType).toBe("prolite")
    expect(out.windows.map((w) => w.id)).toEqual(["weekly"])
    expect(out.notApplicableWindows).toEqual([])
    expect(out.notReportedWindows).toEqual(["5h"])
    expect(out.applicabilityBasis).toContain("5h is not reported, not confirmed non-applicable")
    expect(out.applicabilityBasis).toContain("Some weekly-only ChatGPT/Codex plans, such as some Pro quotas, may have no 5h limit")
  })

  test("weekly-only with other plan types also stays ambiguous", async () => {
    const weekly = { usedPercent: 5, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 }
    for (const planType of [undefined, "not-a-real-plan-secret", "plus", "pro"]) {
      const raw = {
        ordinaryUsageAllowed: true,
        rateLimits: { limitId: "codex", ...(planType ? { planType } : {}), primary: weekly, secondary: null },
      }
      const out = await readGptQuota({ spawn: fakeSpawn([resultLine(raw)]) })
      expect(out.ok).toBe(true)
      expect(out.planType).toBe(planType === "plus" || planType === "pro" ? planType : null)
      expect(out.notApplicableWindows).toEqual([])
      expect(out.notReportedWindows).toEqual(["5h"])
      expect(JSON.stringify(out)).not.toContain("not-a-real-plan-secret")
    }
  })

  test("unparsed secondary window stays not reported", () => {
    const weekly = { usedPercent: 5, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 }
    const out = sanitizeRateLimits({
      ordinaryUsageAllowed: true,
      rateLimits: { limitId: "codex", planType: "prolite", primary: weekly, secondary: { usedPercent: null, windowDurationMins: 300 } },
    })
    expect(out.ok).toBe(true)
    expect(out.notApplicableWindows).toEqual([])
    expect(out.notReportedWindows).toEqual(["5h"])
    expect(out.applicabilityBasis).toContain("not reported, not confirmed non-applicable")
  })

  test("planType is reported only from the sanitized allowlist and never leaks limit names or account data", () => {
    const weekly = { usedPercent: 5, windowDurationMins: 10080, resetsAt: Math.floor(NOW / 1000) + 604800 }
    const out = sanitizeRateLimits({
      accountId: "acct_secret",
      ordinaryUsageAllowed: true,
      rateLimits: { limitId: "codex", limitName: "secret-plan-name", planType: "pro", primary: weekly, secondary: null },
    })
    expect(out.planType).toBe("pro")
    const serialized = JSON.stringify(out)
    expect(serialized).not.toContain("acct_secret")
    expect(serialized).not.toContain("secret-plan-name")
  })

  test("background poll asks app-server to skip reset-credit detail lookup", async () => {
    const written: string[] = []
    await readGptQuota({ spawn: fakeSpawn([resultLine(codexResult)], [], written) })
    const requests = written.join("").trim().split("\n").map((line) => JSON.parse(line))
    expect(requests.map((r) => r.method)).toEqual(["initialize", "initialized", "account/rateLimits/read"])
    expect(requests[2].params).toEqual({ excludeResetCreditDetails: true })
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