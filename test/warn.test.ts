import { describe, expect, test } from "bun:test"
import type { UsageWindow } from "../rpc.js"
import {
  classifyWarnTargets,
  commitRestore,
  commitWarn,
  evaluateQuota,
  formatRelative,
  matchesProvider,
  nextWindowState,
  normalizeWarnState,
  pruneWarnedSession,
  restoreDescription,
  restoreMessageID,
  restoreMessageText,
  restoreToast,
  shortHash,
  warnDescription,
  warnMessageID,
  warnMessageText,
  windowCycleKey,
  type WarnState,
  type WindowWarnState,
} from "../usage.js"

/** 2026-12-09 10:00 UTC — local timezone only affects clock strings, which
 *  the assertions compute from local Date methods like the other suite. */
const NOW = Date.UTC(2026, 11, 9, 10, 0, 0)
const CYCLE = NOW + 2 * 3_600_000

function codingWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: "5h",
    label: "5h",
    kind: "coding",
    usedPercent: 50,
    remainingPercent: 50,
    resetAt: CYCLE,
    used: null,
    quota: null,
    remaining: null,
    ...overrides,
  }
}

function windowState(overrides: Partial<WindowWarnState> = {}): WindowWarnState {
  return {
    cycle: windowCycleKey(codingWindow()),
    lastPercent: 96,
    warnedCycle: windowCycleKey(codingWindow()),
    warnedAt: NOW - 60_000,
    armed: false,
    pingedCycle: null,
    sessions: [delivered()],
    pendingRestore: null,
    ...overrides,
  }
}

function mcpWindow(usedPercent = 99): UsageWindow {
  return codingWindow({ id: "mcp", label: "MCP", kind: "mcp", usedPercent, remainingPercent: 100 - usedPercent })
}

function delivered(sessionID = "ses_a"): { sessionID: string; messageID: string } {
  return { sessionID, messageID: `zai-warn-x-${sessionID}` }
}

describe("formatRelative (reset countdown)", () => {
  test("past or now renders as now", () => {
    expect(formatRelative(NOW - 1000, NOW)).toBe("now")
    expect(formatRelative(NOW, NOW)).toBe("now")
  })

  test("sub-minute, minutes, hours+minutes, days+hours", () => {
    expect(formatRelative(NOW + 30_000, NOW)).toBe("in <1m")
    expect(formatRelative(NOW + 38 * 60_000, NOW)).toBe("in 38m")
    expect(formatRelative(NOW + (2 * 60 + 10) * 60_000, NOW)).toBe("in 2h 10m")
    expect(formatRelative(NOW + 2 * 3_600_000, NOW)).toBe("in 2h")
    expect(formatRelative(NOW + (3 * 24 + 4) * 3_600_000, NOW)).toBe("in 3d 4h")
    expect(formatRelative(NOW + 5 * 24 * 3_600_000, NOW)).toBe("in 5d")
  })
})

describe("nextWindowState (dedup + hysteresis)", () => {
  test("first crossing warns", () => {
    const { warn, restore } = nextWindowState(undefined, codingWindow({ usedPercent: 96 }), 95, NOW)
    expect(warn).toBe(true)
    expect(restore).toBe(null)
  })

  test("same cycle, still over: no second warning", () => {
    const first = nextWindowState(undefined, codingWindow({ usedPercent: 96 }), 95, NOW)
    const committed = first.state
    committed.warnedCycle = windowCycleKey(codingWindow({ usedPercent: 96 }))
    const second = nextWindowState(committed, codingWindow({ usedPercent: 97 }), 95, NOW + 60_000)
    expect(second.warn).toBe(false)
  })

  test("dip below 90 re-arms; a new crossing in the same cycle warns again", () => {
    let state: WindowWarnState | undefined = nextWindowState(undefined, codingWindow({ usedPercent: 96 }), 95, NOW).state
    state.warnedCycle = windowCycleKey(codingWindow())
    // 93 stays inside the hysteresis band: no re-arm.
    state = nextWindowState(state, codingWindow({ usedPercent: 93 }), 95, NOW + 60_000).state
    expect(state.armed).toBe(false)
    // Below 90: re-armed, but not over yet.
    state = nextWindowState(state, codingWindow({ usedPercent: 89 }), 95, NOW + 120_000).state
    expect(state.armed).toBe(true)
    // Back over the threshold: warn again for the same cycle.
    const again = nextWindowState(state, codingWindow({ usedPercent: 96 }), 95, NOW + 180_000)
    expect(again.warn).toBe(true)
  })

  test("a new reset cycle warns fresh", () => {
    let state = nextWindowState(undefined, codingWindow({ usedPercent: 96 }), 95, NOW).state
    state.warnedCycle = windowCycleKey(codingWindow())
    state.armed = false
    const rolled = nextWindowState(state, codingWindow({ usedPercent: 96, resetAt: CYCLE + 5 * 3_600_000 }), 95, NOW + 60_000)
    expect(rolled.warn).toBe(true)
  })

  test("sub-90 warnThreshold keeps a 5-point re-arm band", () => {
    let state = nextWindowState(undefined, codingWindow({ usedPercent: 40 }), 40, NOW).state
    state.warnedCycle = windowCycleKey(codingWindow())
    // 36 sits inside the band [35, 40): no re-arm yet.
    state = nextWindowState(state, codingWindow({ usedPercent: 36 }), 40, NOW + 60_000).state
    expect(state.armed).toBe(false)
    state = nextWindowState(state, codingWindow({ usedPercent: 30 }), 40, NOW + 120_000).state
    expect(state.armed).toBe(true)
    const again = nextWindowState(state, codingWindow({ usedPercent: 41 }), 40, NOW + 180_000)
    expect(again.warn).toBe(true)
  })
})

describe("nextWindowState (after-reset detection)", () => {
  test("cycle rollover with recovered usage pings the warned sessions", () => {
    const sessions = [delivered("ses_a"), delivered("ses_b")]
    const { restore } = nextWindowState(
      windowState({ sessions }),
      codingWindow({ usedPercent: 3, resetAt: CYCLE + 5 * 3_600_000 }),
      95,
      NOW,
    )
    expect(restore).toEqual(sessions)
  })

  test("a sharp drop pings when the warned cycle's reset time has passed", () => {
    const { restore } = nextWindowState(
      windowState({ cycle: String(NOW - 3_600_000), warnedCycle: String(NOW - 3_600_000) }),
      codingWindow({ usedPercent: 4, resetAt: NOW - 3_600_000 }),
      95,
      NOW,
    )
    expect(restore).toEqual([delivered()])
  })

  test("a sharp drop BEFORE the scheduled reset is a glitch, not a reset", () => {
    const { restore, state } = nextWindowState(windowState(), codingWindow({ usedPercent: 4 }), 95, NOW)
    expect(restore).toBe(null)
    // Targets survive for the real reset later in the cycle.
    expect(state.sessions).toEqual([delivered()])
  })

  test("usage back over the threshold: no ping", () => {
    const { restore } = nextWindowState(
      windowState(),
      codingWindow({ usedPercent: 96, resetAt: CYCLE + 5 * 3_600_000 }),
      95,
      NOW,
    )
    expect(restore).toBe(null)
  })

  test("already pinged for this cycle: no second ping", () => {
    const { restore } = nextWindowState(
      windowState({ pingedCycle: windowCycleKey(codingWindow()) }),
      codingWindow({ usedPercent: 3 }),
      95,
      NOW,
    )
    expect(restore).toBe(null)
  })

  test("no warned sessions: nothing to ping", () => {
    const { restore } = nextWindowState(
      windowState({ sessions: [] }),
      codingWindow({ usedPercent: 3, resetAt: CYCLE + 5 * 3_600_000 }),
      95,
      NOW,
    )
    expect(restore).toBe(null)
  })

  test("a mild dip is neither a reset nor a re-arm", () => {
    const { restore } = nextWindowState(windowState(), codingWindow({ usedPercent: 70 }), 95, NOW)
    expect(restore).toBe(null)
  })

  test("windows without a reset time ping on the recovery dip", () => {
    // Warned at 96 with no reset time; usage drops below 90 with the latch set.
    const dipped = nextWindowState(windowState({ cycle: "", warnedCycle: "", armed: true }), codingWindow({ usedPercent: 3, resetAt: null }), 95, NOW)
    expect(dipped.restore).toEqual([delivered()])
    // And again after a fresh warning in the same keyless cycle.
    const rewarned = nextWindowState(
      { ...dipped.state, warnedCycle: "", pendingRestore: null },
      codingWindow({ usedPercent: 96, resetAt: null }),
      95,
      NOW + 60_000,
    )
    expect(rewarned.warn).toBe(true)
  })

  test("a fired restore parks its targets as pending until delivered", () => {
    const { state } = nextWindowState(
      windowState(),
      codingWindow({ usedPercent: 3, resetAt: CYCLE + 5 * 3_600_000 }),
      95,
      NOW,
    )
    expect(state.sessions).toEqual([])
    expect(state.pendingRestore).toEqual([delivered()])
    // Undelivered pings retry on the next evaluation…
    const retry = nextWindowState(state, codingWindow({ usedPercent: 3, resetAt: CYCLE + 5 * 3_600_000 }), 95, NOW + 60_000)
    expect(retry.restore).toEqual([delivered()])
    // …unless usage crossed again, which supersedes them with a new warning.
    const superseded = nextWindowState(
      { ...state, warnedCycle: windowCycleKey(codingWindow()), pendingRestore: [delivered()] },
      codingWindow({ usedPercent: 96, resetAt: CYCLE + 5 * 3_600_000 }),
      95,
      NOW + 60_000,
    )
    expect(superseded.warn).toBe(true)
    expect(superseded.restore).toBe(null)
  })
})

describe("evaluateQuota (snapshot level)", () => {
  test("MCP and other windows never trigger the pause-warning", () => {
    const { actions } = evaluateQuota(
      [mcpWindow(99), codingWindow({ id: "monthly", label: "Monthly", kind: "other", usedPercent: 99 }), codingWindow({ usedPercent: 5 })],
      { windows: {} },
      { warnThreshold: 95, now: NOW },
    )
    expect(actions).toEqual([])
  })

  test("windows crossing together merge into one warn action", () => {
    const { actions } = evaluateQuota(
      [codingWindow({ usedPercent: 96 }), codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97, resetAt: NOW + 30 * 3_600_000 })],
      { windows: {} },
      { warnThreshold: 95, now: NOW },
    )
    expect(actions).toHaveLength(1)
    expect(actions[0].kind).toBe("warn")
    if (actions[0].kind === "warn") expect(actions[0].windows.map((window) => window.id)).toEqual(["5h", "weekly"])
  })

  test("restore actions come before the warn, so a session getting both ends paused", () => {
    const state: WarnState = {
      windows: {
        "5h": windowState(),
      },
    }
    const { actions } = evaluateQuota(
      [codingWindow({ usedPercent: 3, resetAt: CYCLE + 5 * 3_600_000 }), codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97 })],
      state,
      { warnThreshold: 95, now: NOW },
    )
    expect(actions.map((action) => action.kind)).toEqual(["restore", "warn"])
  })

  test("state tracks cycle and percent even without actions", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 12 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    expect(state.windows["5h"].cycle).toBe(String(CYCLE))
    expect(state.windows["5h"].lastPercent).toBe(12)
    expect(state.windows["5h"].warnedCycle).toBe(null)
  })

  test("a window missing from one snapshot keeps its warned state", () => {
    const warned = windowState()
    const vanished = evaluateQuota([], { windows: { "5h": warned } }, { warnThreshold: 95, now: NOW + 60_000 })
    expect(vanished.state.windows["5h"]).toEqual(warned)
    // A week-old entry is dropped instead of carried forever.
    const stale = evaluateQuota([], { windows: { "5h": { ...warned, warnedAt: NOW - 8 * 86_400_000 } } }, { warnThreshold: 95, now: NOW })
    expect(stale.state.windows["5h"]).toBeUndefined()
    // A pending restore outranks staleness — undelivered pings keep retrying.
    const pending = evaluateQuota([], { windows: { "5h": { ...warned, warnedAt: NOW - 8 * 86_400_000, pendingRestore: [delivered()] } } }, { warnThreshold: 95, now: NOW })
    expect(pending.state.windows["5h"]).toBeDefined()
  })

  test("warn actions do not mark the cycle: only commitWarn does", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    expect(state.windows["5h"].warnedCycle).toBe(null)
    const repeat = evaluateQuota([codingWindow({ usedPercent: 97 })], state, { warnThreshold: 95, now: NOW })
    expect(repeat.actions.filter((action) => action.kind === "warn")).toHaveLength(1)
    commitWarn(repeat.state, ["5h"], [delivered("ses_x")], NOW)
    const after = evaluateQuota([codingWindow({ usedPercent: 98 })], repeat.state, { warnThreshold: 95, now: NOW + 60_000 })
    expect(after.actions).toEqual([])
  })
})

describe("commitWarn + prune + normalize", () => {
  test("commit records the cycle, disarms, and stores ping targets", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    commitWarn(state, ["5h"], [delivered("ses_a"), delivered("ses_b")], NOW)
    const window = state.windows["5h"]
    expect(window.warnedCycle).toBe(String(CYCLE))
    expect(window.armed).toBe(false)
    expect(window.sessions.map((entry) => entry.sessionID)).toEqual(["ses_a", "ses_b"])
  })

  test("commit dedupes sessions and ignores empty deliveries", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    commitWarn(state, ["5h"], [delivered("ses_a")], NOW)
    commitWarn(state, ["5h"], [delivered("ses_a"), delivered("ses_b")], NOW)
    expect(state.windows["5h"].sessions).toHaveLength(2)
  })

  test("commitWarn resets the ping bookkeeping for the new warning", () => {
    const state: WarnState = {
      windows: {
        "5h": windowState({
          pingedCycle: "stale",
          pendingRestore: [delivered("ses_z")],
          sessions: [delivered("ses_a")],
        }),
      },
    }
    commitWarn(state, ["5h"], [delivered("ses_b")], NOW + 60_000)
    const window = state.windows["5h"]
    expect(window?.pingedCycle).toBe(null)
    expect(window?.pendingRestore).toBe(null)
    expect(window?.sessions.map((entry) => entry.sessionID)).toEqual(["ses_a", "ses_b"])
  })

  test("commitRestore consumes delivered pings and keeps undelivered pending", () => {
    const fired = [delivered("ses_a"), delivered("ses_b"), delivered("ses_c")]
    const state: WarnState = { windows: { "5h": { ...windowState({ pendingRestore: fired, sessions: [] }) } } }
    commitRestore(state, "5h", fired, [fired[1]])
    expect(state.windows["5h"].pingedCycle).toBe(windowState().cycle)
    expect(state.windows["5h"].pendingRestore).toEqual([fired[0], fired[2]])
    // Total failure: nothing consumed, everything retries.
    const failed: WarnState = { windows: { "5h": { ...windowState({ pendingRestore: fired, sessions: [], pingedCycle: null }) } } }
    commitRestore(failed, "5h", fired, [])
    expect(failed.windows["5h"].pingedCycle).toBe(null)
    expect(failed.windows["5h"].pendingRestore).toEqual(fired)
  })

  test("prune drops a deleted session from every window", () => {
    const state: WarnState = {
      windows: {
        "5h": { ...windowState({ sessions: [delivered("ses_a"), delivered("ses_b")] }) },
        weekly: { ...windowState({ sessions: [delivered("ses_a")] }) },
      },
    }
    expect(pruneWarnedSession(state, "ses_a")).toBe(true)
    expect(state.windows["5h"].sessions.map((entry) => entry.sessionID)).toEqual(["ses_b"])
    expect(pruneWarnedSession(state, "ses_gone")).toBe(false)
  })

  test("normalize drops malformed entries and keeps valid ones", () => {
    const state = normalizeWarnState({
      windows: {
        "5h": { cycle: "123", lastPercent: 96, warnedCycle: "123", warnedAt: 5, armed: false, pingedCycle: null, sessions: [{ sessionID: "s", messageID: "m" }] },
        bad: "nope",
        worse: { cycle: 42, sessions: [{ sessionID: 1 }] },
      },
    })
    expect(Object.keys(state.windows)).toEqual(["5h", "worse"])
    expect(state.windows["5h"].sessions).toEqual([{ sessionID: "s", messageID: "m" }])
    // Garbage fields default instead of poisoning the state machine.
    expect(state.windows["worse"].cycle).toBe("")
    expect(state.windows["worse"].sessions).toEqual([])
    expect(normalizeWarnState(undefined).windows).toEqual({})
    expect(normalizeWarnState({ windows: "x" }).windows).toEqual({})
  })

  function nextWindow(): WindowWarnState {
    return windowState({ cycle: "", lastPercent: 0, warnedCycle: null, warnedAt: 0, armed: false, sessions: [] })
  }
})

describe("classifyWarnTargets", () => {
  const config = { providerIDs: ["zai-coding-plan", "zhipuai-coding-plan"], activeWindowMs: 600_000, now: NOW }
  const base = {
    parentID: null,
    providerID: "zai-coding-plan" as string | null,
    lastActivityMs: NOW - 60_000,
    running: false,
    seenInEvents: true,
  }

  test("active sessions wake (resume true)", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s" }], config)).toEqual([{ sessionID: "s", resume: true }])
  })

  test("mid-execution sessions park (resume false)", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s", running: true }], config)).toEqual([{ sessionID: "s", resume: false }])
  })

  test("stale-but-recent-enough idle sessions park", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s", lastActivityMs: NOW - 20 * 60_000 }], config)).toEqual([
      { sessionID: "s", resume: false },
    ])
  })

  test("sessions idle over a day are skipped entirely", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s", lastActivityMs: NOW - 25 * 3_600_000 }], config)).toEqual([])
  })

  test("subagent children are skipped — the parent decides for them", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "child", parentID: "ses_parent" }], config)).toEqual([])
  })

  test("provider matching: exact, coding-plan substrings, PAYG mismatch", () => {
    expect(matchesProvider("zai-coding-plan", config.providerIDs)).toBe(true)
    expect(matchesProvider("zhipuai-coding-plan", config.providerIDs)).toBe(true)
    // Pay-as-you-go providers are not the coding plan.
    expect(matchesProvider("zhipu", config.providerIDs)).toBe(false)
    expect(matchesProvider("zhipu-legacy", config.providerIDs)).toBe(false)
    expect(matchesProvider("claude-agent", config.providerIDs)).toBe(false)
    expect(matchesProvider(null, config.providerIDs)).toBe(false)
    expect(classifyWarnTargets([{ ...base, sessionID: "s", providerID: "claude-agent" }], config)).toEqual([])
    expect(classifyWarnTargets([{ ...base, sessionID: "s", providerID: "zhipu" }], config)).toEqual([])
  })

  test("model-less sessions count only when seen in events recently", () => {
    const unseen = classifyWarnTargets([{ ...base, sessionID: "s", providerID: null, seenInEvents: false }], config)
    expect(unseen).toEqual([])
    // The model-less fallback needs recency: 20 minutes ago is too old.
    const stale = classifyWarnTargets([{ ...base, sessionID: "s", providerID: null, lastActivityMs: NOW - 20 * 60_000 }], config)
    expect(stale).toEqual([])
    const fresh = classifyWarnTargets([{ ...base, sessionID: "s", providerID: null }], config)
    expect(fresh).toEqual([{ sessionID: "s", resume: true }])
  })
})

describe("warning copy", () => {
  test("warn text carries prefix, windows, percent, reset, instructions, and provenance", () => {
    const text = warnMessageText([codingWindow({ usedPercent: 96.4 }), codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97, resetAt: NOW + 30 * 3_600_000 })], NOW)
    expect(text.startsWith("[zai-usage]")).toBe(true)
    expect(text).toContain("5h window: 96% used")
    expect(text).toContain("Weekly window: 97% used")
    expect(text).toContain("resets ")
    expect(text).toContain("— in 2h")
    expect(text).toContain("— in 30h")
    expect(text).toContain("pause")
    expect(text).toContain("do not start new subagents or large tasks")
    expect(text).toContain("Continue your work after the reset")
    expect(text).toContain("zai-usage plugin")
    expect(text).toContain("not typed by the user")
  })

  test("warn text handles a window without a reset time", () => {
    const text = warnMessageText([codingWindow({ usedPercent: 96, resetAt: null })], NOW)
    expect(text).toContain("(no reset time reported)")
  })

  test("restore text states the window and current usage", () => {
    const text = restoreMessageText(codingWindow({ usedPercent: 3 }), [], NOW)
    expect(text.startsWith("[zai-usage]")).toBe(true)
    expect(text).toContain("Quota restored")
    expect(text).toContain("5h window reset — now 3% used")
    expect(text).toContain("Continue working where you paused")
    expect(text).toContain("zai-usage plugin")
  })

  test("restore text keeps the pause when other windows are still over", () => {
    const weekly = codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97, resetAt: NOW + 30 * 3_600_000 })
    const text = restoreMessageText(codingWindow({ usedPercent: 3 }), [weekly], NOW)
    expect(text).toContain("the Weekly window is still 97% used")
    expect(text).toContain("Keep pausing for")
    expect(text).not.toContain("Continue working where you paused")
    expect(restoreToast(codingWindow({ usedPercent: 3 }), [weekly]).message).toBe("5h window restored: 3% used — Weekly still 97%")
  })

  test("descriptions are short transcript labels", () => {
    expect(warnDescription([codingWindow({ usedPercent: 96 }), codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97 })])).toBe(
      "[zai-usage] quota warning: 5h 96%, Weekly 97%",
    )
    expect(restoreDescription(codingWindow({ usedPercent: 3 }))).toBe("[zai-usage] quota restored: 5h 3%")
  })
})

describe("deterministic message ids", () => {
  test("warn id is stable, per-session, and per-cycle", () => {
    const first = warnMessageID([codingWindow({ usedPercent: 96 })], "ses_a")
    expect(first).toBe(warnMessageID([codingWindow({ usedPercent: 98 })], "ses_a"))
    expect(first).not.toBe(warnMessageID([codingWindow({ usedPercent: 96 })], "ses_b"))
    expect(first).not.toBe(warnMessageID([codingWindow({ usedPercent: 96, resetAt: CYCLE + 1 })], "ses_a"))
    expect(first).toMatch(/^msg_zai-warn-[0-9a-z]+-\d+-ses_a$/)
  })

  test("merged windows share one id; window set changes it", () => {
    const merged = warnMessageID([codingWindow(), codingWindow({ id: "weekly", label: "Weekly" })], "ses_a")
    expect(merged).toBe(warnMessageID([codingWindow({ id: "weekly", label: "Weekly" }), codingWindow()], "ses_a"))
    expect(merged).not.toBe(warnMessageID([codingWindow()], "ses_a"))
  })

  test("restore id is stable and per-cycle", () => {
    const id = restoreMessageID(codingWindow(), "ses_a")
    expect(id).toBe(restoreMessageID(codingWindow({ usedPercent: 9 }), "ses_a"))
    expect(id).not.toBe(restoreMessageID(codingWindow({ resetAt: CYCLE + 1 }), "ses_a"))
    expect(id).not.toBe(restoreMessageID(codingWindow(), "ses_b"))
    expect(id).toMatch(/^msg_zai-restore-[0-9a-z]+-\d+-ses_a$/)
  })

  test("shortHash is stable and input-sensitive", () => {
    expect(shortHash("/home/mast")).toBe(shortHash("/home/mast"))
    expect(shortHash("/home/mast")).not.toBe(shortHash("/home/mast/"))
  })
})
