import { describe, expect, test } from "bun:test"
import type { UsageWindow } from "../rpc.js"
import {
  DEFAULT_WARN_THRESHOLD,
  DEFAULT_WARN_THRESHOLDS,
  classifyWarnTargets,
  commitActivation,
  commitRestore,
  commitWarn,
  deliveryOf,
  evaluateQuota,
  formatRelative,
  heldOnListing,
  matchesProvider,
  nextWindowState,
  planActivation,
  normalizeWarnState,
  planRestore,
  pruneWarnedSession,
  restoreDescription,
  restoreMessageID,
  restoreMessageText,
  restoreToast,
  sessionRunning,
  shortHash,
  warnDescription,
  warnMessageID,
  warnMessageText,
  warningHeld,
  warnWindowFromState,
  windowCycleKey,
  type RestorePlan,
  type WarnState,
  type WarnedSession,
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
    label: "5h",
    warnedCycle: windowCycleKey(codingWindow()),
    warnedLevels: [95],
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

/** A session that was told while work was in flight. */
function delivered(sessionID = "ses_a", overrides: Partial<WarnedSession> = {}): WarnedSession {
  return { sessionID, messageID: `zai-warn-x-${sessionID}`, working: true, delivered: true, owed: false, ...overrides }
}

/** A session idle at the crossing: the warning is held for its next run (D24). */
function owed(sessionID = "ses_a", overrides: Partial<WarnedSession> = {}): WarnedSession {
  return { sessionID, messageID: `zai-warn-x-${sessionID}`, working: false, delivered: false, owed: true, ...overrides }
}

/** A session that was told while idle. */
const idle = (sessionID: string, overrides: Partial<WarnedSession> = {}): WarnedSession => delivered(sessionID, { working: false, ...overrides })

const RESET_NEXT = CYCLE + 5 * 3_600_000
const RESTORED = codingWindow({ usedPercent: 3, resetAt: RESET_NEXT })

/** An empty restore plan, filled in by the test. */
function restorePlan(overrides: Partial<RestorePlan> = {}): RestorePlan {
  return { running: [], owed: [], dropped: [], ...overrides }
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
    expect(warn).toBe(95)
    expect(restore).toBe(null)
  })

  test("same cycle, still over: no second warning", () => {
    const first = nextWindowState(undefined, codingWindow({ usedPercent: 96 }), 95, NOW)
    const committed = first.state
    committed.warnedCycle = windowCycleKey(codingWindow({ usedPercent: 96 }))
    const second = nextWindowState(committed, codingWindow({ usedPercent: 97 }), 95, NOW + 60_000)
    expect(second.warn).toBe(null)
  })

  test("dip below 90 re-arms; a new crossing in the same cycle warns again", () => {
    let state: WindowWarnState | undefined = nextWindowState(undefined, codingWindow({ usedPercent: 96 }), 95, NOW).state
    state.warnedCycle = windowCycleKey(codingWindow())
    // 93 stays inside the hysteresis band: no re-arm.
    state = nextWindowState(state, codingWindow({ usedPercent: 93 }), 95, NOW + 60_000).state
    expect(state.armed).toBe(false)
    // Below 85 (10 under the level): re-armed, but not over yet.
    state = nextWindowState(state, codingWindow({ usedPercent: 84 }), 95, NOW + 120_000).state
    expect(state.armed).toBe(true)
    // Back over the threshold: warn again for the same cycle.
    const again = nextWindowState(state, codingWindow({ usedPercent: 96 }), 95, NOW + 180_000)
    expect(again.warn).toBe(95)
  })

  test("a new reset cycle warns fresh", () => {
    let state = nextWindowState(undefined, codingWindow({ usedPercent: 96 }), 95, NOW).state
    state.warnedCycle = windowCycleKey(codingWindow())
    state.armed = false
    const rolled = nextWindowState(state, codingWindow({ usedPercent: 96, resetAt: CYCLE + 5 * 3_600_000 }), 95, NOW + 60_000)
    expect(rolled.warn).toBe(95)
  })

  test("a low warnThreshold keeps a 10-point re-arm band", () => {
    let state = nextWindowState(undefined, codingWindow({ usedPercent: 40 }), 40, NOW).state
    state.warnedCycle = windowCycleKey(codingWindow())
    // 36 sits inside the band [30, 40): no re-arm yet.
    state = nextWindowState(state, codingWindow({ usedPercent: 36 }), 40, NOW + 60_000).state
    expect(state.armed).toBe(false)
    state = nextWindowState(state, codingWindow({ usedPercent: 29 }), 40, NOW + 120_000).state
    expect(state.armed).toBe(true)
    const again = nextWindowState(state, codingWindow({ usedPercent: 41 }), 40, NOW + 180_000)
    expect(again.warn).toBe(40)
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
    expect(rewarned.warn).toBe(95)
  })

  test("a fired restore parks its targets as pending until delivered", () => {
    const { state } = nextWindowState(windowState(), RESTORED, 95, NOW)
    expect(state.sessions).toEqual([])
    expect(state.pendingRestore).toEqual([delivered()])
    // Undelivered pings retry on the next evaluation…
    const retry = nextWindowState(state, RESTORED, 95, NOW + 60_000)
    expect(retry.restore).toEqual([delivered()])
    // …unless usage crossed again, which supersedes them with a new warning.
    const superseded = nextWindowState(
      { ...state, warnedCycle: windowCycleKey(codingWindow()), pendingRestore: [delivered()] },
      codingWindow({ usedPercent: 96, resetAt: RESET_NEXT }),
      95,
      NOW + 60_000,
    )
    expect(superseded.warn).toBe(95)
    expect(superseded.restore).toBe(null)
  })

  test("a notice held for a session's next run waits; only a failed delivery retries (D24)", () => {
    const held = idle("ses_a", { owed: true })
    const failed = delivered("ses_b")
    const state = windowState({
      cycle: String(RESET_NEXT),
      lastPercent: 3,
      sessions: [],
      pingedCycle: String(RESET_NEXT),
      pendingRestore: [held, failed],
    })
    const retry = nextWindowState(state, RESTORED, 95, NOW + 60_000)
    expect(retry.restore).toEqual([failed])
    expect(retry.state.pendingRestore).toEqual([failed, held])
    // Once the failed one lands, nothing fires on a fetch again: the held
    // notice is delivered when the session starts, or never.
    const settled = { ...retry.state, pendingRestore: [held] }
    const quiet = nextWindowState(settled, RESTORED, 95, NOW + 120_000)
    expect(quiet.restore).toBe(null)
    expect(quiet.state.pendingRestore).toEqual([held])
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
    // A notice merely held for a session does not: it expires with the window (D24).
    const held = evaluateQuota(
      [],
      { windows: { "5h": { ...warned, warnedAt: NOW - 8 * 86_400_000, pendingRestore: [idle("ses_a", { owed: true })] } } },
      { warnThreshold: 95, now: NOW },
    )
    expect(held.state.windows["5h"]).toBeUndefined()
  })

  test("warn actions do not mark the cycle: only commitWarn does", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    expect(state.windows["5h"].warnedCycle).toBe(null)
    const repeat = evaluateQuota([codingWindow({ usedPercent: 97 })], state, { warnThreshold: 95, now: NOW })
    expect(repeat.actions.filter((action) => action.kind === "warn")).toHaveLength(1)
    commitWarn(repeat.state, ["5h"], [delivered("ses_x")], [], NOW, 95)
    const after = evaluateQuota([codingWindow({ usedPercent: 98 })], repeat.state, { warnThreshold: 95, now: NOW + 60_000 })
    expect(after.actions).toEqual([])
  })
})

describe("commitWarn + prune + normalize", () => {
  test("commit records the cycle, disarms, and stores ping targets", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    commitWarn(state, ["5h"], [delivered("ses_a"), delivered("ses_b")], [], NOW)
    const window = state.windows["5h"]
    expect(window.warnedCycle).toBe(String(CYCLE))
    expect(window.armed).toBe(false)
    expect(window.sessions.map((entry) => entry.sessionID)).toEqual(["ses_a", "ses_b"])
  })

  test("commit dedupes sessions and ignores empty deliveries", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    commitWarn(state, ["5h"], [delivered("ses_a")], [], NOW)
    commitWarn(state, ["5h"], [delivered("ses_a"), delivered("ses_b")], [], NOW)
    expect(state.windows["5h"].sessions).toHaveLength(2)
  })

  test("a session warned again while working becomes a restore target", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    commitWarn(state, ["5h"], [idle("ses_a")], [], NOW)
    expect(state.windows["5h"].sessions).toEqual([idle("ses_a")])
    // Re-armed and warned again, this time mid-run: the pause is now the plugin's to undo.
    commitWarn(state, ["5h"], [delivered("ses_a")], [], NOW + 60_000)
    expect(state.windows["5h"].sessions).toEqual([delivered("ses_a")])
    // The other way round, a session that was working stays a restore target.
    commitWarn(state, ["5h"], [idle("ses_a")], [], NOW + 120_000)
    expect(state.windows["5h"].sessions).toEqual([delivered("ses_a")])
  })

  test("over the cap the newest stay, whatever they were doing when told", () => {
    const { state } = evaluateQuota([codingWindow({ usedPercent: 96 })], { windows: {} }, { warnThreshold: 95, now: NOW })
    commitWarn(state, ["5h"], [delivered("ses_work"), ...Array.from({ length: 25 }, (_, index) => idle("ses_idle_" + index))], [], NOW)
    const sessions = state.windows["5h"].sessions
    expect(sessions).toHaveLength(20)
    // The oldest six go, the working one first of them — nothing is decided
    // on `working` (D25) — and the newest fill the cap.
    expect(sessions[0].sessionID).toBe("ses_idle_5")
    expect(sessions.map((entry) => entry.sessionID)).not.toContain("ses_work")
  })

  test("pruning a deleted session also drops its pending restore", () => {
    const state: WarnState = {
      windows: {
        "5h": windowState({ sessions: [delivered("ses_a"), delivered("ses_b")], pendingRestore: [delivered("ses_a")] }),
        weekly: windowState({ pendingRestore: [idle("ses_a", { owed: true }), delivered("ses_c")] }),
      },
    }
    expect(pruneWarnedSession(state, "ses_a")).toBe(true)
    expect(state.windows["5h"].sessions).toEqual([delivered("ses_b")])
    expect(state.windows["5h"].pendingRestore).toBe(null)
    expect(state.windows["weekly"].pendingRestore).toEqual([delivered("ses_c")])
    expect(pruneWarnedSession(state, "ses_a")).toBe(false)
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
    commitWarn(state, ["5h"], [delivered("ses_b")], [], NOW + 60_000)
    const window = state.windows["5h"]
    expect(window?.pingedCycle).toBe(null)
    expect(window?.pendingRestore).toBe(null)
    expect(window?.sessions.map((entry) => entry.sessionID)).toEqual(["ses_a", "ses_b"])
  })

  test("commitRestore consumes delivered notices and keeps undelivered pending", () => {
    const fired = [delivered("ses_a"), delivered("ses_b"), delivered("ses_c")]
    const state: WarnState = { windows: { "5h": windowState({ pendingRestore: null, sessions: [] }) } }
    commitRestore(state, "5h", restorePlan({ running: fired }), [fired[1]])
    expect(state.windows["5h"].pingedCycle).toBe(windowState().cycle)
    expect(state.windows["5h"].pendingRestore).toEqual([fired[0], fired[2]])
    // Total failure: nothing consumed, everything retries.
    const failed: WarnState = { windows: { "5h": windowState({ pendingRestore: null, sessions: [], pingedCycle: null }) } }
    commitRestore(failed, "5h", restorePlan({ running: fired }), [])
    expect(failed.windows["5h"].pingedCycle).toBe(null)
    expect(failed.windows["5h"].pendingRestore).toEqual(fired)
  })

  test("commitRestore keeps a held notice owed and leaves an earlier one alone (D24)", () => {
    const earlier = idle("ses_z", { owed: true })
    const state: WarnState = { windows: { "5h": windowState({ pendingRestore: [earlier], sessions: [] }) } }
    const plan = restorePlan({
      running: [delivered("ses_b")],
      owed: [idle("ses_a")],
      dropped: [owed("ses_c")],
    })
    commitRestore(state, "5h", plan, [delivered("ses_b")])
    expect(state.windows["5h"].pingedCycle).toBe(windowState().cycle)
    expect(state.windows["5h"].pendingRestore).toEqual([earlier, idle("ses_a", { owed: true })])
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
        "5h": {
          cycle: "123",
          lastPercent: 96,
          warnedCycle: "123",
          warnedAt: 5,
          armed: false,
          pingedCycle: null,
          sessions: [
            { sessionID: "s", messageID: "m" },
            { sessionID: "w", messageID: "m", working: true },
            { sessionID: "x", messageID: "m", working: "yes" },
            { sessionID: "o", messageID: "m", owed: true },
            { sessionID: "p", messageID: "m", working: true, delivered: true, owed: true },
            { sessionID: "q", messageID: "m", owed: "yes" },
          ],
        },
        bad: "nope",
        worse: { cycle: 42, sessions: [{ sessionID: 1 }] },
      },
    })
    expect(Object.keys(state.windows)).toEqual(["5h", "worse"])
    // Entries stored before `working` existed read as not working; only a
    // literal true keeps it working. Entries stored before `delivered`
    // and `owed` existed read as told and not owed (D24): nothing was ever
    // held then, so nothing already sent is sent again.
    expect(state.windows["5h"].sessions).toEqual([
      { sessionID: "s", messageID: "m", working: false, delivered: true, owed: false },
      { sessionID: "w", messageID: "m", working: true, delivered: true, owed: false },
      { sessionID: "x", messageID: "m", working: false, delivered: true, owed: false },
      { sessionID: "o", messageID: "m", working: false, delivered: false, owed: true },
      { sessionID: "p", messageID: "m", working: true, delivered: true, owed: true },
      { sessionID: "q", messageID: "m", working: false, delivered: true, owed: false },
    ])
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

  test("an idle session inside the wake window is woken — the opt-in (resume true)", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s" }], config)).toEqual([{ sessionID: "s", resume: true, working: false }])
  })

  test("mid-execution sessions are steered, never resumed (resume false)", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s", running: true }], config)).toEqual([{ sessionID: "s", resume: false, working: true }])
  })

  test("stale-but-recent-enough idle sessions park", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s", lastActivityMs: NOW - 20 * 60_000 }], config)).toEqual([
      { sessionID: "s", resume: false, working: false },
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
    expect(fresh).toEqual([{ sessionID: "s", resume: true, working: false }])
  })

  test("a wider wake window wakes idle sessions without widening targeting", () => {
    const wide = { ...config, wakeWindowMs: 24 * 3_600_000 }
    // Idle 20 minutes: outside the activity window, inside the wake window.
    expect(classifyWarnTargets([{ ...base, sessionID: "s", lastActivityMs: NOW - 20 * 60_000 }], wide)).toEqual([
      { sessionID: "s", resume: true, working: false },
    ])
    // The activity window still decides whether a model-less session counts.
    expect(
      classifyWarnTargets([{ ...base, sessionID: "s", providerID: null, lastActivityMs: NOW - 20 * 60_000 }], wide),
    ).toEqual([])
    // The 24h target lookback still skips truly stale sessions.
    expect(
      classifyWarnTargets([{ ...base, sessionID: "s", lastActivityMs: NOW - 25 * 3_600_000 }], {
        ...wide,
        wakeWindowMs: 48 * 3_600_000,
      }),
    ).toEqual([])
  })

  test("mid-execution sessions are never resumed, even inside a wide wake window", () => {
    const wide = { ...config, wakeWindowMs: 24 * 3_600_000 }
    expect(classifyWarnTargets([{ ...base, sessionID: "s", running: true }], wide)).toEqual([
      { sessionID: "s", resume: false, working: true },
    ])
  })

  test("a zero wake window never wakes an idle session — it is held for its next run", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "s" }], { ...config, wakeWindowMs: 0 })).toEqual([
      { sessionID: "s", resume: false, working: false },
    ])
  })

  test("a parent with a running subagent is woken whatever its idle time (D8, D25)", () => {
    const parent = { ...base, sessionID: "ses_parent", lastActivityMs: NOW - 2 * 3_600_000, childrenRunning: true }
    const child = { ...base, sessionID: "ses_child", parentID: "ses_parent", running: true }
    // The child is skipped (D8). The parent is woken at the default wake
    // window, two hours idle: the pause has to reach it while the child runs.
    expect(classifyWarnTargets([parent, child], { ...config, wakeWindowMs: 0 })).toEqual([
      { sessionID: "ses_parent", resume: true, working: true },
    ])
    // Recent or not, a window or none: the wake does not depend on it.
    expect(classifyWarnTargets([{ ...parent, lastActivityMs: NOW - 60_000 }], config)).toEqual([
      { sessionID: "ses_parent", resume: true, working: true },
    ])
    // A parent that is mid-run itself is steered, never resumed: a wake would
    // only queue a second run behind the one in progress.
    expect(classifyWarnTargets([{ ...parent, running: true }], { ...config, wakeWindowMs: 0 })).toEqual([
      { sessionID: "ses_parent", resume: false, working: true },
    ])
    // The day's lookback still applies, as to any session.
    expect(classifyWarnTargets([{ ...parent, lastActivityMs: NOW - 25 * 3_600_000 }], { ...config, wakeWindowMs: 0 })).toEqual([])
  })

  test("a parent whose subagents are idle is an ordinary idle session", () => {
    expect(classifyWarnTargets([{ ...base, sessionID: "p", childrenRunning: false }], config)).toEqual([
      { sessionID: "p", resume: true, working: false },
    ])
    expect(classifyWarnTargets([{ ...base, sessionID: "p", childrenRunning: false, lastActivityMs: NOW - 20 * 60_000 }], config)).toEqual([
      { sessionID: "p", resume: false, working: false },
    ])
  })
})

describe("sessionRunning", () => {
  test("tracked by events, or busy with no later idle", () => {
    expect(sessionRunning(undefined, true)).toBe(true)
    expect(sessionRunning({ busy: 10, idle: 20 }, true)).toBe(true)
    expect(sessionRunning({ busy: 10 }, false)).toBe(true)
    expect(sessionRunning({ busy: 10, idle: 20 }, false)).toBe(false)
    expect(sessionRunning({ idle: 20 }, false)).toBe(false)
    expect(sessionRunning(undefined, false)).toBe(false)
  })
})

describe("planRestore", () => {
  const stateOf = (...entries: Array<[string, boolean, boolean]>) =>
    new Map(entries.map(([sessionID, running, archived]) => [sessionID, { running, archived }]))

  test("wakes nobody: a running session is told, every idle one is owed the notice (D25)", () => {
    const working = delivered("ses_work")
    const resting = idle("ses_idle")
    const running = delivered("ses_busy")
    const archived = delivered("ses_gone")
    const plan = planRestore(
      [working, resting, running, archived],
      stateOf(["ses_busy", true, false], ["ses_gone", false, true]),
    )
    expect(plan.running).toEqual([running])
    // Working when warned or not, archived included: an idle session is owed
    // the notice for its next run, and nothing is written into it now (D24).
    expect(plan.owed).toEqual([working, resting, archived])
    expect(plan.dropped).toEqual([])
  })

  test("a session that cannot be read counts as idle", () => {
    expect(planRestore([delivered("ses_work"), idle("ses_idle")], new Map())).toEqual(
      restorePlan({ owed: [delivered("ses_work"), idle("ses_idle")] }),
    )
  })

  test("a running session is told now whether or not it was working", () => {
    const plan = planRestore([idle("ses_a"), delivered("ses_b")], stateOf(["ses_a", true, false], ["ses_b", true, false]))
    expect(plan).toEqual(restorePlan({ running: [idle("ses_a"), delivered("ses_b")] }))
  })

  test("a session that only owes a warning gets nothing", () => {
    const plan = planRestore([owed("ses_a"), idle("ses_b")], new Map())
    expect(plan.dropped).toEqual([owed("ses_a")])
    expect(plan.owed).toEqual([idle("ses_b")])
    expect(plan.running).toEqual([])
  })

  test("a session told at a lower level and owed a higher one is owed the notice, or told if running", () => {
    const partial = owed("ses_a", { working: true, delivered: true })
    expect(planRestore([partial], new Map())).toEqual(restorePlan({ owed: [partial] }))
    expect(planRestore([partial], stateOf(["ses_a", true, false]))).toEqual(restorePlan({ running: [partial] }))
  })
})

describe("warningHeld (the crossing's rule)", () => {
  test("an idle session is held; work in flight, or a delivery that wakes it, is told now", () => {
    const resting = { sessionID: "s", resume: false, working: false }
    expect(warningHeld(resting, false)).toBe(true)
    expect(warningHeld({ ...resting, working: true }, false)).toBe(false)
    // `wake` is the delivery's effective resume — the target's own, or
    // simulate's override: a forced wake is told, and simulate's
    // `resume: false` holds an in-window idle session instead of parking a
    // message in it.
    expect(warningHeld(resting, true)).toBe(false)
    expect(warningHeld({ ...resting, resume: true }, true)).toBe(false)
    expect(warningHeld({ ...resting, resume: true }, false)).toBe(true)
  })

  test("at the default wake window a mid-run session is steered, a parent with a running subagent is woken, an idle session is held", () => {
    const config = { providerIDs: ["zai-coding-plan"], activeWindowMs: 600_000, now: NOW, wakeWindowMs: 0 }
    const base = { parentID: null, providerID: "zai-coding-plan" as string | null, lastActivityMs: NOW - 3_600_000, running: false, seenInEvents: true }
    const midRun = classifyWarnTargets([{ ...base, sessionID: "run", running: true }], config)[0]
    const parent = classifyWarnTargets(
      [
        { ...base, sessionID: "ses_parent", childrenRunning: true },
        { ...base, sessionID: "child", parentID: "ses_parent", running: true },
      ],
      config,
    )[0]
    // The mid-run session is steered, never resumed; the parent is woken
    // (D25). Neither is held: each has work in flight (D8), so the warning
    // reaches it at the crossing.
    expect(midRun).toEqual({ sessionID: "run", resume: false, working: true })
    expect(parent).toEqual({ sessionID: "ses_parent", resume: true, working: true })
    expect(warningHeld(midRun, false)).toBe(false)
    expect(warningHeld(parent, true)).toBe(false)
    const old = classifyWarnTargets([{ ...base, sessionID: "old" }], config)[0]
    expect(old).toEqual({ sessionID: "old", resume: false, working: false })
    expect(warningHeld(old, false)).toBe(true)
  })

  test("the listing's hold counts the wake window: an idle session inside it goes on to the re-read", () => {
    const inWindow = { sessionID: "s", resume: true, working: false }
    const idle = { sessionID: "s", resume: false, working: false }
    // A live evaluation (no override): the opt-in wake is not held on the
    // way to the re-read — the one place the window used to be lost.
    expect(heldOnListing(inWindow, undefined)).toBe(false)
    expect(heldOnListing(idle, undefined)).toBe(true)
    // simulate: true forces every idle session on, false holds every one.
    expect(heldOnListing(idle, true)).toBe(false)
    expect(heldOnListing(inWindow, false)).toBe(true)
    // Work in flight is never held, whatever simulate asks.
    expect(heldOnListing({ ...idle, working: true }, false)).toBe(false)
  })

  test("after the re-read, work in flight is told as it stands; simulate moves only what has nothing in flight", () => {
    const parent = { sessionID: "p", resume: true, working: true }
    // A parent with a running subagent is woken whatever simulate says (rule 1).
    expect(deliveryOf(parent, undefined)).toEqual({ held: false, resume: true, wokenChild: true })
    expect(deliveryOf(parent, false)).toEqual({ held: false, resume: true, wokenChild: true })
    // A session in a run of its own is steered, never resumed.
    const midRun = { sessionID: "r", resume: false, working: true }
    expect(deliveryOf(midRun, true)).toEqual({ held: false, resume: false, wokenChild: false })
    const inWindow = { sessionID: "w", resume: true, working: false }
    expect(deliveryOf(inWindow, undefined)).toEqual({ held: false, resume: true, wokenChild: false })
    const idle = { sessionID: "i", resume: false, working: false }
    expect(deliveryOf(idle, undefined)).toEqual({ held: true, resume: false, wokenChild: false })
    expect(deliveryOf(idle, false)).toEqual({ held: true, resume: false, wokenChild: false })
    expect(deliveryOf(idle, true)).toEqual({ held: false, resume: true, wokenChild: false })
  })
})

describe("held warnings and activation (D24)", () => {
  const config = { warnThreshold: DEFAULT_WARN_THRESHOLD, warnThresholds: DEFAULT_WARN_THRESHOLDS, now: NOW }

  /** Runs the crossings up to 90% with `ses_a` idle at each — held every time. */
  function heldThrough(): WarnState {
    let state: WarnState = { windows: {} }
    for (const percent of [45, 65, 92]) {
      const pass = evaluateQuota([codingWindow({ usedPercent: percent })], state, config)
      const warn = pass.actions.find((action) => action.kind === "warn")
      if (warn?.kind === "warn") commitWarn(pass.state, ["5h"], [], [owed("ses_a")], NOW, warn.level)
      state = pass.state
    }
    return state
  }

  test("a held session is recorded as owed, and the level counts as warned", () => {
    const first = evaluateQuota([codingWindow({ usedPercent: 45 })], { windows: {} }, config)
    commitWarn(first.state, ["5h"], [], [owed("ses_a")], NOW, 40)
    expect(first.state.windows["5h"].sessions).toEqual([owed("ses_a")])
    expect(first.state.windows["5h"].warnedLevels).toEqual([40])
    // The next fetch does not warn the same level again.
    expect(evaluateQuota([codingWindow({ usedPercent: 46 })], first.state, config).actions).toEqual([])
  })

  test("idle through every level: one owed entry, told once at the highest level still crossed", () => {
    const state = heldThrough()
    const window = state.windows["5h"]
    expect(window.warnedLevels).toEqual([40, 60, 90])
    expect(window.sessions).toEqual([owed("ses_a")])
    const plan = planActivation(state, "ses_a", { warnThreshold: 40 })
    expect(plan.restores).toEqual([])
    expect(plan.expired).toEqual([])
    expect(plan.warning?.level).toBe(90)
    expect(plan.warning?.messageID).toBe("zai-warn-x-ses_a")
    expect(plan.warning?.windows.map((entry) => [entry.id, entry.usedPercent, entry.label, entry.resetAt])).toEqual([["5h", 92, "5h", CYCLE]])
    // The text is the crossing's copy, with the latest reading.
    const text = warnMessageText(plan.warning!.windows, NOW, plan.warning!.level, DEFAULT_WARN_THRESHOLDS)
    expect(text).toContain("usage at 90%")
    expect(text).toContain("5h window: 92% used")
    expect(text).toContain("Move all work to other subscriptions")
    // Told at the start of its run: the session counts as told while running.
    commitActivation(state, plan, { restored: [], warned: true })
    expect(window.sessions).toEqual([{ ...owed("ses_a"), working: true, delivered: true, owed: false }])
    // The next start has nothing left to tell.
    expect(planActivation(state, "ses_a", { warnThreshold: 40 })).toEqual({ restores: [], warning: null, expired: [] })
  })

  test("a delivery that fails leaves the notice owed; a level no longer crossed releases it", () => {
    const state = heldThrough()
    const plan = planActivation(state, "ses_a", { warnThreshold: 40 })
    commitActivation(state, plan, { restored: [], warned: false })
    expect(state.windows["5h"].sessions).toEqual([owed("ses_a")])
    // Usage dipped to 45: still over 40, so the notice is owed at 40, not 90.
    const dipped = evaluateQuota([codingWindow({ usedPercent: 45 })], state, config).state
    const lower = planActivation(dipped, "ses_a", { warnThreshold: 40 })
    expect(lower.warning?.level).toBe(40)
    expect(lower.warning?.windows[0].usedPercent).toBe(45)
    // Under every warned level: the hold ends and the session is forgotten.
    const restored = evaluateQuota([RESTORED], dipped, config)
    expect(restored.actions.map((action) => action.kind)).toEqual(["restore"])
    const plan2 = planRestore([owed("ses_a")], new Map())
    expect(plan2.dropped).toEqual([owed("ses_a")])
    commitRestore(restored.state, "5h", plan2, [])
    expect(restored.state.windows["5h"].sessions).toEqual([])
    expect(restored.state.windows["5h"].pendingRestore).toBe(null)
    expect(planActivation(restored.state, "ses_a", { warnThreshold: 40 })).toEqual({ restores: [], warning: null, expired: [] })
  })

  test("a session told at one level and held at the next is owed the notice; once released it stays told", () => {
    const first = evaluateQuota([codingWindow({ usedPercent: 45 })], { windows: {} }, config)
    commitWarn(first.state, ["5h"], [delivered("ses_a")], [], NOW, 40)
    const second = evaluateQuota([codingWindow({ usedPercent: 92 })], first.state, config)
    const warn = second.actions.find((action) => action.kind === "warn")
    if (warn?.kind === "warn") commitWarn(second.state, ["5h"], [], [owed("ses_a")], NOW, warn.level)
    expect(warn?.kind === "warn" ? warn.level : null).toBe(60)
    expect(second.state.windows["5h"].sessions).toEqual([{ ...owed("ses_a"), working: true, delivered: true }])
    const plan = planActivation(second.state, "ses_a", { warnThreshold: 40 })
    expect(plan.warning?.level).toBe(60)
    commitActivation(second.state, plan, { restored: [], warned: false })
    // Later, under every warned level: released, but kept as a restore target.
    const dipped = { windows: { "5h": { ...second.state.windows["5h"], lastPercent: 20 } } }
    const released = planActivation(dipped, "ses_a", { warnThreshold: 40 })
    expect(released).toEqual({ restores: [], warning: null, expired: [{ windowID: "5h", kind: "warning", entry: owed("ses_a", { working: true, delivered: true }) }] })
    commitActivation(dipped, released, { restored: [], warned: false })
    expect(dipped.windows["5h"].sessions).toEqual([delivered("ses_a")])
  })

  test("windows owed together merge into one warning at the highest level", () => {
    let state = heldThrough()
    const weekly = codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97, resetAt: NOW + 30 * 3_600_000 })
    const pass = evaluateQuota([codingWindow({ usedPercent: 92 }), weekly], state, config)
    for (const action of pass.actions) {
      if (action.kind === "warn") commitWarn(pass.state, action.windows.map((window) => window.id), [], [owed("ses_a")], NOW, action.level)
    }
    state = pass.state
    // The weekly window's first crossing warns at 40 only; 5h is owed at 90.
    expect(state.windows.weekly.sessions).toEqual([owed("ses_a")])
    expect(state.windows.weekly.warnedLevels).toEqual([40])
    const plan = planActivation(state, "ses_a", { warnThreshold: 40 })
    expect(plan.warning?.level).toBe(90)
    expect(plan.warning?.windows.map((window) => window.id)).toEqual(["5h", "weekly"])
    expect(plan.warning?.entries.map((entry) => entry.windowID)).toEqual(["5h", "weekly"])
  })

  test("a session owed nothing gets an empty plan, told or never targeted", () => {
    const state = heldThrough()
    expect(planActivation(state, "ses_never", { warnThreshold: 40 })).toEqual({ restores: [], warning: null, expired: [] })
    commitWarn(state, ["5h"], [delivered("ses_told")], [owed("ses_a")], NOW, 40)
    expect(planActivation(state, "ses_told", { warnThreshold: 40 })).toEqual({ restores: [], warning: null, expired: [] })
  })

  test("an owed restore is told first, and one for a window back over the threshold is released", () => {
    let state = heldThrough()
    // The 5h window restores while the weekly one crosses at 40: `ses_a` only
    // owes the 5h warning, so the restore gives it nothing there.
    const weekly = codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97, resetAt: NOW + 30 * 3_600_000 })
    const pass = evaluateQuota([RESTORED, weekly], state, config)
    expect(pass.actions.map((action) => action.kind)).toEqual(["restore", "warn"])
    commitRestore(pass.state, "5h", restorePlan({ dropped: [owed("ses_a")] }), [])
    expect(pass.state.windows["5h"].sessions).toEqual([])
    expect(pass.state.windows["5h"].pendingRestore).toBe(null)
    // A session told the weekly warning while idle is owed that cycle's restore.
    commitWarn(pass.state, ["weekly"], [idle("ses_b")], [], NOW, 40)
    state = pass.state
    const weeklyRestored = evaluateQuota(
      [RESTORED, { ...weekly, resetAt: NOW + 40 * 3_600_000, usedPercent: 10 }],
      state,
      config,
    )
    expect(weeklyRestored.actions.map((action) => action.kind)).toEqual(["restore"])
    commitRestore(weeklyRestored.state, "weekly", restorePlan({ owed: [idle("ses_b")] }), [])
    expect(weeklyRestored.state.windows.weekly.pendingRestore).toEqual([idle("ses_b", { owed: true })])
    const plan = planActivation(weeklyRestored.state, "ses_b", { warnThreshold: 40 })
    expect(plan.warning).toBe(null)
    expect(plan.restores.map((restore) => [restore.windowID, restore.window.label, restore.window.usedPercent, restore.window.resetAt])).toEqual([
      ["weekly", "Weekly", 10, NOW + 40 * 3_600_000],
    ])
    expect(restoreMessageText(plan.restores[0].window, [RESTORED], NOW)).toContain("the Weekly window reset — now 10% used")
    commitActivation(weeklyRestored.state, plan, { restored: ["weekly"], warned: false })
    expect(weeklyRestored.state.windows.weekly.pendingRestore).toBe(null)
    // Back over the threshold before the session starts: the notice is void.
    const again = evaluateQuota([{ ...weekly, resetAt: NOW + 40 * 3_600_000, usedPercent: 97 }], weeklyRestored.state, config)
    const warn = again.actions.find((action) => action.kind === "warn")
    expect(warn?.kind === "warn" ? warn.level : null).toBe(40)
    if (warn?.kind === "warn") commitWarn(again.state, ["weekly"], [], [owed("ses_c")], NOW, warn.level)
    expect(again.state.windows.weekly.pendingRestore).toBe(null)
    const stale: WarnState = { windows: { weekly: { ...again.state.windows.weekly, pendingRestore: [idle("ses_c", { owed: true })], sessions: [] } } }
    const released = planActivation(stale, "ses_c", { warnThreshold: 40 })
    expect(released).toEqual({ restores: [], warning: null, expired: [{ windowID: "weekly", kind: "restore", entry: idle("ses_c", { owed: true }) }] })
    commitActivation(stale, released, { restored: [], warned: false })
    expect(stale.windows.weekly.pendingRestore).toBe(null)
  })

  test("the whole cycle for a session told while running: idle at the reset, owed the notice, told on activation", () => {
    // Told at 40 while running, then idle; held at 60 and 90.
    let state: WarnState = { windows: {} }
    const first = evaluateQuota([codingWindow({ usedPercent: 45 })], state, config)
    commitWarn(first.state, ["5h"], [delivered("ses_a")], [], NOW, 40)
    state = first.state
    const second = evaluateQuota([codingWindow({ usedPercent: 92 })], state, config)
    commitWarn(second.state, ["5h"], [], [owed("ses_a")], NOW, 90)
    state = second.state
    // The reset: told while running and idle now — nobody is woken (D25),
    // the notice is owed like any idle session's.
    const restored = evaluateQuota([RESTORED], state, config)
    expect(restored.actions.map((action) => action.kind)).toEqual(["restore"])
    const plan = planRestore([owed("ses_a", { working: true, delivered: true })], new Map())
    expect(plan.running).toEqual([])
    commitRestore(restored.state, "5h", plan, [])
    expect(restored.state.windows["5h"].pendingRestore).toEqual([{ ...owed("ses_a", { working: true, delivered: true }), owed: true }])
    // Told at its next run, with nothing left of the void warning.
    const activation = planActivation(restored.state, "ses_a", { warnThreshold: 40 })
    expect(activation.warning).toBe(null)
    expect(activation.restores.map((restore) => restore.windowID)).toEqual(["5h"])
    commitActivation(restored.state, activation, { restored: ["5h"], warned: false })
    expect(restored.state.windows["5h"].pendingRestore).toBe(null)
    expect(restored.state.windows["5h"].sessions).toEqual([])
  })

  test("warnWindowFromState reads the latest evaluated window", () => {
    expect(warnWindowFromState("weekly", { ...windowState(), cycle: String(CYCLE), lastPercent: 41.5, label: "Weekly" })).toEqual({
      id: "weekly",
      label: "Weekly",
      kind: "coding",
      usedPercent: 41.5,
      remainingPercent: 58.5,
      resetAt: CYCLE,
      used: null,
      quota: null,
      remaining: null,
    })
    // No label stored (state from before it existed): the id names it. No
    // cycle: no reset time.
    expect(warnWindowFromState("5h", { ...windowState(), cycle: "", label: "" })).toMatchObject({ label: "5h", resetAt: null })
  })
})

describe("warning levels", () => {
  const config = { warnThreshold: 60, warnThresholds: [60, 80], now: NOW }

  test("crossing 60 then 80 warns twice in one cycle, then stops", () => {
    const first = evaluateQuota([codingWindow({ usedPercent: 65 })], { windows: {} }, config)
    const firstWarn = first.actions.find((action) => action.kind === "warn")
    expect(firstWarn?.kind === "warn" ? firstWarn.level : null).toBe(60)
    commitWarn(first.state, ["5h"], [delivered()], [], NOW, 60)
    const second = evaluateQuota([codingWindow({ usedPercent: 85 })], first.state, config)
    const secondWarn = second.actions.find((action) => action.kind === "warn")
    expect(secondWarn?.kind === "warn" ? secondWarn.level : null).toBe(80)
    commitWarn(second.state, ["5h"], [delivered()], [], NOW + 60_000, 80)
    const third = evaluateQuota([codingWindow({ usedPercent: 86 })], second.state, config)
    expect(third.actions.filter((action) => action.kind === "warn")).toEqual([])
  })

  test("a dip below the re-arm gap lets a level warn again", () => {
    const first = evaluateQuota([codingWindow({ usedPercent: 65 })], { windows: {} }, config)
    commitWarn(first.state, ["5h"], [delivered()], [], NOW, 60)
    // 49 is under the 50 re-arm threshold.
    const dip = evaluateQuota([codingWindow({ usedPercent: 49 })], first.state, config)
    const again = evaluateQuota([codingWindow({ usedPercent: 65 })], dip.state, config)
    expect(again.actions.some((action) => action.kind === "warn" && action.level === 60)).toBe(true)
  })

  test("a state stored before levels existed does not re-warn them", () => {
    const old = normalizeWarnState({ windows: { "5h": { cycle: String(CYCLE), lastPercent: 96, warnedCycle: String(CYCLE), warnedAt: NOW - 60_000, armed: false, pingedCycle: null, sessions: [] } } })
    expect(old.windows["5h"].warnedLevels).toEqual([])
    const next = nextWindowState(old.windows["5h"], codingWindow({ usedPercent: 96 }), 60, NOW, [60, 80])
    expect(next.warn).toBe(null)
  })

  test("copy follows the band: spread at 40, reserve at 60, pause at 90", () => {
    expect(warnMessageText([codingWindow()], NOW, 40)).toContain("spread smaller or easier tasks")
    expect(warnMessageText([codingWindow()], NOW, 40)).toContain("usage at 40%")
    expect(warnMessageText([codingWindow()], NOW, 60)).toContain("Reserve the Z.AI coding plan for review, planning")
    expect(warnMessageText([codingWindow()], NOW, 90)).toContain("Move all work to other subscriptions")
  })

  test("the default margins warn at 40, 60 and 90", () => {
    let state: WarnState = { windows: {} }
    const levels = { warnThreshold: DEFAULT_WARN_THRESHOLD, warnThresholds: DEFAULT_WARN_THRESHOLDS, now: NOW }
    const seen: number[] = []
    for (const percent of [45, 65, 92]) {
      const pass = evaluateQuota([codingWindow({ usedPercent: percent })], state, levels)
      const warn = pass.actions.find((action) => action.kind === "warn")
      if (warn?.kind === "warn") {
        seen.push(warn.level)
        commitWarn(pass.state, ["5h"], [delivered()], [], NOW, warn.level)
      }
      state = pass.state
    }
    expect(seen).toEqual([40, 60, 90])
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
    expect(text).toContain("Move all work to other subscriptions")
    expect(text).toContain("Do not start new tasks or subagents")
    expect(text).toContain("finish only what cannot move")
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
    expect(text).toContain("This clears the earlier quota warning")
    expect(text).toContain("zai-usage plugin")
  })

  test("restore text keeps the pause when other windows are still over", () => {
    const weekly = codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97, resetAt: NOW + 30 * 3_600_000 })
    const text = restoreMessageText(codingWindow({ usedPercent: 3 }), [weekly], NOW)
    expect(text).toContain("the Weekly window is still 97% used")
    expect(text).toContain("Keep holding off on large tasks")
    expect(restoreToast(codingWindow({ usedPercent: 3 }), [weekly]).message).toBe("5h window restored: 3% used — Weekly still 97%")
  })

  test("the restore text never asks a woken session to continue: nobody is woken (D25)", () => {
    // Steered into a running session or read at the next run, the notice
    // informs: one that paused picks its work up, one that did not has
    // nothing to do.
    const plain = restoreMessageText(codingWindow({ usedPercent: 3 }), [], NOW)
    expect(plain).not.toContain("Continue working where you paused")
    const weekly = codingWindow({ id: "weekly", label: "Weekly", usedPercent: 97, resetAt: NOW + 30 * 3_600_000 })
    expect(restoreMessageText(codingWindow({ usedPercent: 3 }), [weekly], NOW)).not.toContain("Keep pausing")
  })

  test("a parent woken because its subagent still runs hears why (D25)", () => {
    const plain = warnMessageText([codingWindow({ usedPercent: 92 })], NOW, 90)
    const woken = warnMessageText([codingWindow({ usedPercent: 92 })], NOW, 90, DEFAULT_WARN_THRESHOLDS, true)
    expect(plain).not.toContain("still running")
    const note = "A subagent you started is still running on this plan, which is why you were woken: apply the above to its work as well.\n"
    expect(woken).toContain(note.trim())
    // Everything else is the crossing's own text: the advice and the provenance line.
    expect(woken.replace(note, "")).toBe(plain)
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
    expect(first).toMatch(/^msg_zai-warn-[0-9a-z]+-\d+-0-ses_a$/)
    // Each level is its own message: 60 and 80 in one cycle must not collide.
    expect(first).not.toBe(warnMessageID([codingWindow({ usedPercent: 96 })], "ses_a", 80))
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
